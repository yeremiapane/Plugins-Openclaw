package router

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/openclaw/superlink/hub/internal/registry"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// peerConn fixes identity at handshake and serializes all data-frame writes.
type peerConn struct {
	peerID       string
	ws           *websocket.Conn
	writeTimeout time.Duration
	liveWrite    func() time.Duration
	log          *slog.Logger

	writeMu   sync.Mutex
	closeOnce sync.Once
}

func newPeerConn(peerID string, ws *websocket.Conn, writeTimeout time.Duration, log *slog.Logger) *peerConn {
	return &peerConn{peerID: peerID, ws: ws, writeTimeout: writeTimeout, log: log}
}

// PeerID returns the handshake-authenticated identity for this connection.
func (c *peerConn) PeerID() string { return c.peerID }

// Send marshals env and writes it as a single text frame, bounded by the
// connection's write timeout and serialised against all other writers.
func (c *peerConn) Send(ctx context.Context, env protocol.Envelope) error {
	data, err := json.Marshal(env)
	if err != nil {
		return err
	}
	return c.writeBytes(ctx, data)
}

func (c *peerConn) writeBytes(ctx context.Context, data []byte) error {
	timeout := c.writeTimeout
	if c.liveWrite != nil {
		if d := c.liveWrite(); d > 0 {
			timeout = d
		}
	}
	wctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.ws.Write(wctx, websocket.MessageText, data)
}

// wakeFrame is a control frame (not an envelope): it only tells the peer to
// poll for work now. It carries no data, so a lost or ignored frame is
// harmless; the peer still polls on a timer.
var wakeFrame = []byte(`{"type":"wake","topic":"skills"}`)

// Wake sends the skills wake-up frame, bounded by the write timeout.
func (c *peerConn) Wake(ctx context.Context) error { return c.writeBytes(ctx, wakeFrame) }

// Close performs at most one normal close handshake.
func (c *peerConn) Close(reason string) {
	c.closeOnce.Do(func() {
		_ = c.ws.Close(websocket.StatusNormalClosure, truncateReason(reason))
	})
}

// CloseNow skips the close handshake for non-blocking revocation.
func (c *peerConn) CloseNow() {
	c.closeOnce.Do(func() {
		_ = c.ws.CloseNow()
	})
}

// truncateReason bounds a close reason to the RFC6455 control-frame limit
// (125 bytes total; keep well under for the status/code overhead).
func truncateReason(s string) string {
	const max = 120
	if len(s) > max {
		return s[:max]
	}
	return s
}

var _ registry.Conn = (*peerConn)(nil)
