// owner_subscribe.go serves the per-conversation owner subscribe WSS endpoint.
// Authentication follows the same post-upgrade pattern as the peer WSS: the
// client sends a bearer token in the first frame (the WebSocket API in Node.js
// and browsers cannot set custom HTTP headers on the upgrade request).

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/coder/websocket"

	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/notification"
)

// OwnerSubProtocol is required for every owner subscribe WSS upgrade.
const OwnerSubProtocol = "superlink.owner.v1"

// OwnerSubscribeConfig holds tunables for the owner subscribe handler.
type OwnerSubscribeConfig struct {
	WriteTimeout     time.Duration
	PingInterval     time.Duration
	HandshakeTimeout time.Duration
	// MaxWait is the maximum time the handler will wait before sending a
	// "timeout" event and closing. Zero means no server-side limit.
	MaxWait time.Duration
}

func (c OwnerSubscribeConfig) withDefaults() OwnerSubscribeConfig {
	if c.WriteTimeout <= 0 {
		c.WriteTimeout = 10 * time.Second
	}
	if c.PingInterval <= 0 {
		c.PingInterval = 20 * time.Second
	}
	if c.HandshakeTimeout <= 0 {
		c.HandshakeTimeout = 10 * time.Second
	}
	return c
}

// ownerEvent is a JSON frame pushed to the connected owner.
type ownerEvent struct {
	Type           string        `json:"type"`
	ConversationID string        `json:"conversationId,omitempty"`
	TurnID         string        `json:"turnId,omitempty"`
	PeerID         string        `json:"peerId,omitempty"`
	Status         string        `json:"status,omitempty"`
	Text           string        `json:"text,omitempty"`
	Messages       []messageView `json:"messages,omitempty"`
	Reason         string        `json:"reason,omitempty"`
}

type messageView struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Text      string `json:"text,omitempty"`
	CreatedAt string `json:"createdAt"`
}

// ownerAuthFrame is the first client frame: bearer authentication.
type ownerAuthFrame struct {
	Type   string `json:"type"`
	Bearer string `json:"bearer"`
}

// OwnerSubscribeHandler serves GET /v1/conversations/{id}/subscribe.
type OwnerSubscribeHandler struct {
	auth   *auth.Authenticator
	conv   Conversationer
	waiter *notification.Waiter
	config OwnerSubscribeConfig
}

// NewOwnerSubscribeHandler creates the handler with required dependencies.
func NewOwnerSubscribeHandler(
	authr *auth.Authenticator,
	conv Conversationer,
	waiter *notification.Waiter,
	cfg OwnerSubscribeConfig,
) *OwnerSubscribeHandler {
	return &OwnerSubscribeHandler{
		auth:   authr,
		conv:   conv,
		waiter: waiter,
		config: cfg.withDefaults(),
	}
}

func (h *OwnerSubscribeHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	conversationID := r.PathValue("id")
	if !validID(conversationID) {
		writeProblem(w, http.StatusBadRequest)
		return
	}

	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols: []string{OwnerSubProtocol},
	})
	if err != nil {
		return
	}
	if ws.Subprotocol() != OwnerSubProtocol {
		ws.Close(websocket.StatusPolicyViolation, "unsupported subprotocol")
		return
	}

	connCtx, cancel := context.WithCancel(r.Context())
	defer cancel()

	// Authenticate via the first frame (bearer token).
	ownerID, ok := h.authenticateFirstFrame(connCtx, ws)
	if !ok {
		ws.Close(websocket.StatusPolicyViolation, "authentication failed")
		return
	}

	// Drain further client frames in the background to process close/pong.
	go func() {
		defer cancel()
		for {
			if _, _, err := ws.Read(connCtx); err != nil {
				return
			}
		}
	}()

	// Send initial state.
	if terminal := h.sendCurrentState(connCtx, ws, ownerID, conversationID); terminal {
		ws.Close(websocket.StatusNormalClosure, "conversation already terminal")
		return
	}

	// Wait loop: subscribe, wait for notification, send updated state, repeat.
	var maxTimer <-chan time.Time
	if h.config.MaxWait > 0 {
		t := time.NewTimer(h.config.MaxWait)
		defer t.Stop()
		maxTimer = t.C
	}

	pingTicker := time.NewTicker(h.config.PingInterval)
	defer pingTicker.Stop()

	for {
		ch := h.waiter.Subscribe(conversationID)

		select {
		case <-connCtx.Done():
			h.waiter.Unsubscribe(conversationID, ch)
			return

		case <-maxTimer:
			h.waiter.Unsubscribe(conversationID, ch)
			h.writeEvent(connCtx, ws, ownerEvent{
				Type:           "timeout",
				ConversationID: conversationID,
			})
			ws.Close(websocket.StatusNormalClosure, "max wait exceeded")
			return

		case <-pingTicker.C:
			pctx, pcancel := context.WithTimeout(connCtx, h.config.WriteTimeout)
			err := ws.Ping(pctx)
			pcancel()
			if err != nil {
				h.waiter.Unsubscribe(conversationID, ch)
				return
			}

		case <-ch:
			if terminal := h.sendCurrentState(connCtx, ws, ownerID, conversationID); terminal {
				ws.Close(websocket.StatusNormalClosure, "conversation terminal")
				return
			}
		}
	}
}

// authenticateFirstFrame reads the client's auth frame and validates the bearer.
func (h *OwnerSubscribeHandler) authenticateFirstFrame(ctx context.Context, ws *websocket.Conn) (string, bool) {
	readCtx, readCancel := context.WithTimeout(ctx, h.config.HandshakeTimeout)
	defer readCancel()

	_, data, err := ws.Read(readCtx)
	if err != nil {
		return "", false
	}

	var frame ownerAuthFrame
	if err := json.Unmarshal(data, &frame); err != nil || frame.Type != "auth" || frame.Bearer == "" {
		return "", false
	}

	// Build a fake HTTP request to reuse the existing authenticator.
	fakeReq, _ := http.NewRequest("GET", "/", nil)
	fakeReq.Header.Set("Authorization", "Bearer "+frame.Bearer)
	id, err := h.auth.Authenticate(fakeReq)
	if err != nil {
		return "", false
	}
	if !id.Scopes.Has(auth.ScopeConversationSubscribe) {
		return "", false
	}

	h.writeEvent(ctx, ws, ownerEvent{Type: "authenticated"})
	return id.OwnerID, true
}

// sendCurrentState reads the conversation state from the DB and pushes it to
// the client. Returns true if the conversation is in a terminal state or has an answer.
func (h *OwnerSubscribeHandler) sendCurrentState(ctx context.Context, ws *websocket.Conn, ownerID, conversationID string) bool {
	messages, conv, err := h.conv.ListMessages(ctx, ownerID, conversationID)
	if err != nil {
		h.writeEvent(ctx, ws, ownerEvent{Type: "error", Reason: "conversation not found or not authorized"})
		return true
	}

	views := make([]messageView, 0, len(messages))
	var latestAnswerText string
	var latestClarificationText string
	var latestTurnID string
	for _, m := range messages {
		text := extractText(m.BodyJSON)
		views = append(views, messageView{
			ID:        m.ID,
			Kind:      m.Kind,
			Text:      text,
			CreatedAt: m.CreatedAt.Format(time.RFC3339),
		})
		switch m.Kind {
		case "ANSWER":
			latestAnswerText = text
			latestClarificationText = ""
			latestTurnID = m.TurnID
		case "CLARIFICATION_REQUEST":
			latestClarificationText = text
			latestTurnID = m.TurnID
		case "CLARIFICATION_RESPONSE":
			latestClarificationText = ""
		}
	}

	status := string(conv.Status)
	isTerminal := conv.Status == domain.ConversationClosed || conv.Status == domain.ConversationExpired

	eventType := "state"
	if latestAnswerText != "" {
		eventType = "answer"
	} else if latestClarificationText != "" {
		eventType = "clarification_request"
	} else if isTerminal {
		eventType = "terminal"
	}

	evt := ownerEvent{
		Type:           eventType,
		ConversationID: conversationID,
		PeerID:         conv.PeerID,
		Status:         status,
		Messages:       views,
	}
	if latestAnswerText != "" {
		evt.Text = latestAnswerText
		evt.TurnID = latestTurnID
	}
	if latestClarificationText != "" {
		evt.Text = latestClarificationText
		evt.TurnID = latestTurnID
	}

	h.writeEvent(ctx, ws, evt)
	return isTerminal || latestAnswerText != ""
}

func (h *OwnerSubscribeHandler) writeEvent(ctx context.Context, ws *websocket.Conn, evt ownerEvent) {
	data, err := json.Marshal(evt)
	if err != nil {
		return
	}
	wctx, wcancel := context.WithTimeout(ctx, h.config.WriteTimeout)
	defer wcancel()
	_ = ws.Write(wctx, websocket.MessageText, data)
}

func extractText(bodyJSON json.RawMessage) string {
	if len(bodyJSON) == 0 {
		return ""
	}
	var body struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal(bodyJSON, &body); err != nil {
		return ""
	}
	return body.Text
}
