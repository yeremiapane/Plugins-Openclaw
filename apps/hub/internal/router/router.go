// Package router authenticates peer WSS connections, validates and authorizes
// frames, and binds every action and ACK to the handshake identity.
package router

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	"github.com/openclaw/superlink/hub/internal/metrics"
	"github.com/openclaw/superlink/hub/internal/ratelimit"
	"github.com/openclaw/superlink/hub/internal/registry"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// Subprotocol is required for every peer WSS upgrade.
const Subprotocol = "superlink.v1"

// PeerAuthenticator authenticates the challenge-response handshake.
type PeerAuthenticator interface {
	IssueChallenge(ctx context.Context, peerID string) (enrollment.Challenge, error)
	VerifyChallengeResponse(ctx context.Context, peerID string, nonce, signature []byte) error
}

// ConversationACL authorizes and records untrusted peer responses.
type ConversationACL interface {
	AuthorizePeerMessage(ctx context.Context, peerID string, kind protocol.MessageKind) error
	RecordPeerAnswer(ctx context.Context, peerID, conversationID, turnID, answer string, attachments []protocol.AttachmentRef) (domain.Message, error)
	RequestClarification(ctx context.Context, peerID, conversationID, turnID, requestID, question string) (domain.Message, error)
}

// DeliveryAcker binds ACKs to the authenticated peer.
type DeliveryAcker interface {
	Ack(ctx context.Context, deliveryID, authPeerID string) (domain.Delivery, error)
	AckByMessageID(ctx context.Context, messageID, authPeerID string) (domain.Delivery, error)
}

// Options holds connection-local router knobs; Registry owns the global cap.
type Options struct {
	// HandshakeTimeout bounds the whole challenge/PoP exchange before the first
	// envelope frame (slowloris protection on the handshake).
	HandshakeTimeout time.Duration
}

func (o Options) withDefaults() Options {
	if o.HandshakeTimeout <= 0 {
		o.HandshakeTimeout = handshakeDefault
	}
	return o
}

// Dependencies are the injected collaborators for a Router.
type Dependencies struct {
	Registry      *registry.Registry
	Auth          PeerAuthenticator
	Conversations ConversationACL
	Deliveries    DeliveryAcker
	Config        config.Config
	Live          *config.Slot // when set, connection limits follow the panel snapshot
	Logger        *slog.Logger
	Options       Options
}

func (d Dependencies) current() config.Config {
	if d.Live != nil {
		return d.Live.Get()
	}
	return d.Config
}

// Router serves the peer-connect WSS endpoint. It is an http.Handler mounted by
// C3 at GET /v1/peer/connect.
type Router struct {
	deps    Dependencies
	opts    Options
	baseCtx context.Context
}

// New fails closed on missing dependencies and ties connections to baseCtx.
func New(baseCtx context.Context, deps Dependencies) (*Router, error) {
	if deps.Registry == nil {
		return nil, errors.New("router: Registry is required")
	}
	if deps.Auth == nil {
		return nil, errors.New("router: Auth is required")
	}
	if deps.Conversations == nil {
		return nil, errors.New("router: Conversations is required")
	}
	if deps.Deliveries == nil {
		return nil, errors.New("router: Deliveries is required")
	}
	if deps.Logger == nil {
		deps.Logger = slog.Default()
	}
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	return &Router{deps: deps, opts: deps.Options.withDefaults(), baseCtx: baseCtx}, nil
}

// ServeHTTP authenticates and serves one WSS connection until closure.
func (rt *Router) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{Subprotocol}})
	if err != nil {
		// Accept already wrote an HTTP error response.
		return
	}
	if ws.Subprotocol() != Subprotocol {
		ws.Close(websocket.StatusPolicyViolation, "unsupported subprotocol")
		return
	}
	// Reject oversized frames before decoding.
	ws.SetReadLimit(int64(rt.deps.current().MaxMessageBytes))

	connCtx, cancel := context.WithCancel(rt.baseCtx)
	defer cancel()

	peerID, err := rt.handshake(connCtx, ws)
	if err != nil {
		metrics.WSSConnectionsRejectedTotal.WithLabelValues(metrics.ReasonHandshakeFailed).Inc()
		rt.deps.Logger.Info("peer handshake rejected", "remote", r.RemoteAddr)
		ws.Close(websocket.StatusPolicyViolation, "handshake failed")
		return
	}

	c := newPeerConn(peerID, ws, rt.deps.current().WSSWriteTimeout, rt.deps.Logger)
	c.liveWrite = func() time.Duration { return rt.deps.current().WSSWriteTimeout }

	evicted, ok := rt.deps.Registry.Register(c)
	if !ok {
		metrics.WSSConnectionsRejectedTotal.WithLabelValues(metrics.ReasonRegistryCapacity).Inc()
		rt.deps.Logger.Warn("peer connection rejected: registry at capacity", "peer_id", peerID)
		ws.Close(websocket.StatusTryAgainLater, "server at capacity")
		return
	}
	if evicted != nil {
		// A fresh authenticated connection replaces the old one.
		evicted.Close("replaced by new connection")
	}
	metrics.WSSConnectionsAcceptedTotal.Inc()
	metrics.WSSConnectionsActive.Inc()
	rt.deps.Logger.Info("peer connected", "peer_id", peerID)

	defer func() {
		cancel()
		rt.deps.Registry.Remove(peerID, c)
		metrics.WSSConnectionsActive.Dec()
		c.Close("connection closed")
		rt.deps.Logger.Info("peer disconnected", "peer_id", peerID)
	}()

	// A connection-local bucket bounds DB/audit amplification without map growth.
	frameLimiter := ratelimit.New(rt.deps.current().PeerQPS, rt.deps.current().PeerBurst)

	go rt.keepalive(connCtx, cancel, c)
	rt.readLoop(connCtx, c, frameLimiter)
}

// keepalive cancels dead connections; control-frame pings need no data-write lock.
func (rt *Router) keepalive(ctx context.Context, cancel context.CancelFunc, c *peerConn) {
	timer := time.NewTimer(time.Hour)
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
	defer timer.Stop()
	for {
		interval := rt.deps.current().WSSPingInterval
		if interval <= 0 {
			return // pinging disabled; the read deadline still detects silent peers
		}
		timer.Reset(interval)
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			writeTimeout := rt.deps.current().WSSWriteTimeout
			if writeTimeout <= 0 {
				writeTimeout = time.Second
			}
			pctx, pcancel := context.WithTimeout(ctx, writeTimeout)
			err := c.ws.Ping(pctx)
			pcancel()
			if err != nil {
				cancel()
				return
			}
		}
	}
}

// readLoop validates and dispatches timeout-bounded inbound frames.
func (rt *Router) readLoop(ctx context.Context, c *peerConn, frameLimiter *ratelimit.TokenBucket) {
	for {
		cur := rt.deps.current()
		// Message size and the per-connection frame budget follow the panel on
		// the next frame. The handshake limit was fixed when the socket opened.
		if cur.MaxMessageBytes > 0 {
			c.ws.SetReadLimit(int64(cur.MaxMessageBytes))
		}
		if frameLimiter != nil {
			frameLimiter.SetLimits(cur.PeerQPS, cur.PeerBurst)
		}
		readTimeout := cur.WSSReadTimeout
		rctx := ctx
		var rcancel context.CancelFunc
		if readTimeout > 0 {
			rctx, rcancel = context.WithTimeout(ctx, readTimeout)
		}
		_, data, err := c.ws.Read(rctx)
		if rcancel != nil {
			rcancel()
		}
		if err != nil {
			return // closed, read deadline, oversized (StatusMessageTooBig), or shutdown
		}

		// Tear down floods instead of letting them pin a reader or amplify DB work.
		if frameLimiter != nil && !frameLimiter.Allow() {
			metrics.WSSFramesRejectedTotal.WithLabelValues(metrics.ReasonFrameRateExceeded).Inc()
			rt.deps.Logger.Info("peer inbound rate exceeded; closing", "peer_id", c.peerID)
			c.Close("inbound rate exceeded")
			return
		}

		var env protocol.Envelope
		if err := decodeStrictFrame(data, &env); err != nil {
			metrics.WSSFramesRejectedTotal.WithLabelValues(metrics.ReasonFrameMalformed).Inc()
			c.Close("malformed frame")
			return
		}
		// Structural validation precedes authorization and dispatch.
		if err := protocol.Validate(env, rt.deps.current().MaxMessageBytes); err != nil {
			metrics.WSSFramesRejectedTotal.WithLabelValues(metrics.ReasonFrameInvalid).Inc()
			c.Close("invalid envelope")
			return
		}

		rt.dispatch(ctx, c.peerID, env)
	}
}

// dispatch authorizes before routing and never trusts frame identity fields.
func (rt *Router) dispatch(ctx context.Context, authPeerID string, env protocol.Envelope) {
	// Keep peer-kind policy centralized in ConversationACL.
	if err := rt.deps.Conversations.AuthorizePeerMessage(ctx, authPeerID, env.Type); err != nil {
		return
	}

	switch env.Type {
	case protocol.KindAnswer:
		// Record only against an existing owner turn.
		text, attachments, err := payloadText(env.Payload)
		if err != nil {
			return
		}
		if _, err := rt.deps.Conversations.RecordPeerAnswer(ctx, authPeerID, env.ConversationID, env.TurnID, text, attachments); err != nil {
			rt.deps.Logger.Info("peer answer rejected", "peer_id", authPeerID, "conversation_id", env.ConversationID)
		}

	case protocol.KindClarificationRequest:
		// MessageID is stable across retries and unique per request.
		text, _, err := payloadText(env.Payload)
		if err != nil {
			return
		}
		if _, err := rt.deps.Conversations.RequestClarification(ctx, authPeerID, env.ConversationID, env.TurnID, env.MessageID, text); err != nil {
			rt.deps.Logger.Info("peer clarification rejected", "peer_id", authPeerID, "conversation_id", env.ConversationID)
		}

	case protocol.KindAck:
		// Bind ReplyTo ACKs to the handshake identity.
		ackedMessageID := env.ReplyTo
		if ackedMessageID == "" {
			return // nothing to ack; drop
		}
		if _, err := rt.deps.Deliveries.AckByMessageID(ctx, ackedMessageID, authPeerID); err != nil {
			rt.deps.Logger.Info("peer ack rejected", "peer_id", authPeerID)
		}

	case protocol.KindHeartbeat:
		// The read itself refreshes liveness.
	}
}

// payloadText strictly validates wire shape; the service separately verifies
// ownership of referenced attachments before persistence.
func payloadText(raw json.RawMessage) (string, []protocol.AttachmentRef, error) {
	if len(raw) == 0 {
		return "", nil, errors.New("missing text payload")
	}
	var body struct {
		Text        string                   `json:"text"`
		Attachments []protocol.AttachmentRef `json:"attachments,omitempty"`
	}
	if err := decodeStrictFrame(raw, &body); err != nil {
		return "", nil, err
	}
	if strings.TrimSpace(body.Text) == "" {
		return "", nil, errors.New("empty text payload")
	}
	if err := protocol.ValidateAttachmentRefs(body.Attachments); err != nil {
		return "", nil, fmt.Errorf("invalid attachments: %w", err)
	}
	return body.Text, body.Attachments, nil
}
