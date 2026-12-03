package router

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/coder/websocket"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// Handshake control-frame discriminators.
const (
	frameHello     = "hello"     // client -> server: claims a peerID
	frameChallenge = "challenge" // server -> client: single-use nonce to sign
	frameProof     = "proof"     // client -> server: Ed25519 signature over nonce
	frameConnected = "connected" // server -> client: handshake accepted
)

// clientHello selects a challenge; it does not establish identity.
type clientHello struct {
	Type   string `json:"type"`
	PeerID string `json:"peerId"`
}

// serverChallenge carries the base64 single-use nonce the peer must sign.
type serverChallenge struct {
	Type  string `json:"type"`
	Nonce string `json:"nonce"`
}

// clientProof carries the base64 Ed25519 signature over the issued nonce.
type clientProof struct {
	Type      string `json:"type"`
	Signature string `json:"signature"`
}

// serverResult signals handshake acceptance (or a non-secret failure reason).
type serverResult struct {
	Type   string `json:"type"`
	Reason string `json:"reason,omitempty"`
}

var errHandshake = errors.New("router: handshake failed")

// handshake returns only an identity proven against a server-issued nonce.
func (rt *Router) handshake(ctx context.Context, ws *websocket.Conn) (string, error) {
	timeout := rt.deps.current().WSSHandshakeTimeout
	if timeout <= 0 {
		timeout = rt.opts.HandshakeTimeout
	}
	hctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var hello clientHello
	if err := readFrame(hctx, ws, &hello); err != nil {
		return "", fmt.Errorf("%w: read hello: %w", errHandshake, err)
	}
	if hello.Type != frameHello || hello.PeerID == "" || len(hello.PeerID) > protocol.MaxIDLen {
		return "", fmt.Errorf("%w: malformed hello", errHandshake)
	}

	// Enrollment audits challenge denial.
	ch, err := rt.deps.Auth.IssueChallenge(hctx, hello.PeerID)
	if err != nil {
		return "", fmt.Errorf("%w: issue challenge", errHandshake)
	}

	if err := writeFrame(hctx, ws, serverChallenge{
		Type:  frameChallenge,
		Nonce: base64.StdEncoding.EncodeToString(ch.Nonce),
	}); err != nil {
		return "", fmt.Errorf("%w: write challenge: %w", errHandshake, err)
	}

	var proof clientProof
	if err := readFrame(hctx, ws, &proof); err != nil {
		return "", fmt.Errorf("%w: read proof: %w", errHandshake, err)
	}
	if proof.Type != frameProof {
		return "", fmt.Errorf("%w: malformed proof", errHandshake)
	}
	sig, err := base64.StdEncoding.DecodeString(proof.Signature)
	if err != nil {
		return "", fmt.Errorf("%w: proof encoding", errHandshake)
	}

	// Enrollment verifies key, state, freshness, and nonce use.
	if err := rt.deps.Auth.VerifyChallengeResponse(hctx, hello.PeerID, ch.Nonce, sig); err != nil {
		return "", fmt.Errorf("%w: verify", errHandshake)
	}

	if err := writeFrame(hctx, ws, serverResult{Type: frameConnected}); err != nil {
		return "", fmt.Errorf("%w: write connected: %w", errHandshake, err)
	}
	return hello.PeerID, nil
}

// readFrame reads one text frame and JSON-decodes it into v, bounded by ctx.
func readFrame(ctx context.Context, ws *websocket.Conn, v any) error {
	_, data, err := ws.Read(ctx)
	if err != nil {
		return err
	}
	return decodeStrictFrame(data, v)
}

// decodeStrictFrame accepts exactly one JSON object matching the destination
// shape. Unknown fields and concatenated JSON values are protocol violations.
func decodeStrictFrame(data []byte, v any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errors.New("trailing JSON value")
	}
	return nil
}

// writeFrame JSON-encodes v and writes it as a single text frame. Handshake
// writes are single-goroutine (pre-registration) so they need no write mutex.
func writeFrame(ctx context.Context, ws *websocket.Conn, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return ws.Write(ctx, websocket.MessageText, data)
}

// handshakeDefault is the fallback handshake timeout when Options leaves it 0.
const handshakeDefault = 10 * time.Second
