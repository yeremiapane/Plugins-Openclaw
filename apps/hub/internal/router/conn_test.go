package router

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// newConnPair starts an httptest server that accepts exactly one WSS
// connection, wraps the server side in a peerConn, and returns it paired with
// the dialed client connection. websocket.Accept hijacks the raw net.Conn via
// http.Hijacker, so the socket stays open after the handler goroutine returns
// and no goroutine needs to be kept alive to hold it open.
func newConnPair(t *testing.T, peerID string, writeTimeout time.Duration) (*peerConn, *websocket.Conn) {
	t.Helper()
	connCh := make(chan *peerConn, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{Subprotocol}})
		if err != nil {
			return
		}
		connCh <- newPeerConn(peerID, ws, writeTimeout, discardLogger())
	}))
	t.Cleanup(srv.Close)

	client := dialClient(t, srv)
	select {
	case pc := <-connCh:
		return pc, client
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for the server-side connection")
		return nil, nil
	}
}

// readResult carries the outcome of an asynchronous client Read.
type readResult struct {
	err error
}

// readAsync starts reading from ws in the background and returns a channel
// that receives the single result. Used so the client is already blocked in
// Read (ready to echo a close frame) before the server-side Close call that
// triggers it, instead of the two racing.
func readAsync(ws *websocket.Conn) <-chan readResult {
	done := make(chan readResult, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _, err := ws.Read(ctx)
		done <- readResult{err: err}
	}()
	return done
}

// waitReadClose waits (bounded) for an readAsync result and asserts it is a
// websocket.CloseError.
func waitReadClose(t *testing.T, done <-chan readResult) websocket.CloseError {
	t.Helper()
	select {
	case r := <-done:
		var ce websocket.CloseError
		if !errors.As(r.err, &ce) {
			t.Fatalf("Read err = %v, want a websocket.CloseError", r.err)
		}
		return ce
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for the async read to complete")
		return websocket.CloseError{}
	}
}

func TestPeerConnPeerID(t *testing.T) {
	pc, _ := newConnPair(t, "peer_1", 2*time.Second)
	if got := pc.PeerID(); got != "peer_1" {
		t.Fatalf("PeerID() = %q, want %q", got, "peer_1")
	}
}

// TestPeerConnSendSerializesConcurrentWriters fires many concurrent Send
// calls and verifies the client observes exactly one well-formed JSON frame
// per call, with no interleaved/corrupt bytes. Any failure to hold writeMu
// around the marshal+write would show up here as a frame that fails to
// decode, or decodes into unexpected/duplicate content.
func TestPeerConnSendSerializesConcurrentWriters(t *testing.T) {
	pc, client := newConnPair(t, "peer_1", 2*time.Second)

	const n = 50
	want := make(map[string]bool, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("msg_%d", i)
		want[id] = true
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			env := protocol.Envelope{
				Version:   protocol.Version,
				MessageID: id,
				Type:      protocol.KindHeartbeat,
				Timestamp: time.Now(),
			}
			if err := pc.Send(context.Background(), env); err != nil {
				t.Errorf("Send(%s): %v", id, err)
			}
		}(id)
	}
	wg.Wait()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	got := make(map[string]bool, n)
	for i := 0; i < n; i++ {
		_, data, err := client.Read(ctx)
		if err != nil {
			t.Fatalf("client Read (frame %d): %v", i, err)
		}
		var env protocol.Envelope
		if err := json.Unmarshal(data, &env); err != nil {
			t.Fatalf("decode frame %d: %v (data=%q)", i, err, data)
		}
		if env.Type != protocol.KindHeartbeat {
			t.Fatalf("frame %d: type = %q, want %q", i, env.Type, protocol.KindHeartbeat)
		}
		if got[env.MessageID] {
			t.Fatalf("duplicate messageId %q received", env.MessageID)
		}
		got[env.MessageID] = true
	}

	if len(got) != len(want) {
		t.Fatalf("got %d distinct frames, want %d", len(got), len(want))
	}
	for id := range want {
		if !got[id] {
			t.Fatalf("never received expected frame %q", id)
		}
	}
}

func TestPeerConnCloseIsIdempotentAndFirstCallWins(t *testing.T) {
	pc, client := newConnPair(t, "peer_1", 2*time.Second)

	// The client must already be reading when Close's close handshake writes
	// the close frame: coder/websocket's Close waits (up to a hardcoded 5s)
	// for the peer to echo its own close frame back, and a client Read only
	// performs that echo once it observes the close frame. Starting the read
	// first keeps the round trip near-instant instead of burning the full 5s.
	readDone := readAsync(client)

	pc.Close("first reason")
	pc.Close("second reason") // must be a no-op: no panic, no second close frame
	pc.Close("third reason")

	ce := waitReadClose(t, readDone)
	if ce.Code != websocket.StatusNormalClosure {
		t.Fatalf("close code = %v, want StatusNormalClosure", ce.Code)
	}
	if ce.Reason != "first reason" {
		t.Fatalf("close reason = %q, want %q (the FIRST Close call must win)", ce.Reason, "first reason")
	}
}

func TestPeerConnCloseNowIsIdempotent(t *testing.T) {
	pc, client := newConnPair(t, "peer_1", 2*time.Second)

	pc.CloseNow()
	pc.CloseNow() // must be a no-op: no panic
	pc.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, err := client.Read(ctx)
	if err == nil {
		t.Fatal("client Read: want an error after CloseNow, got nil")
	}
	// CloseNow skips the close handshake entirely, so the client must see an
	// abrupt network-level failure, NOT a well-formed WebSocket CloseError.
	var ce websocket.CloseError
	if errors.As(err, &ce) {
		t.Fatalf("Read err = %v (a CloseError), want an abrupt non-handshake closure", err)
	}
}

// TestPeerConnCloseThenCloseNowSharesOnce documents a real subtlety: Close
// and CloseNow share one sync.Once, so whichever is called FIRST decides how
// the connection actually closes; the other becomes a no-op.
func TestPeerConnCloseThenCloseNowSharesOnce(t *testing.T) {
	pc, client := newConnPair(t, "peer_1", 2*time.Second)
	readDone := readAsync(client) // see TestPeerConnCloseIsIdempotentAndFirstCallWins

	pc.Close("graceful")
	pc.CloseNow() // must be a no-op; Close already consumed closeOnce

	ce := waitReadClose(t, readDone)
	if ce.Code != websocket.StatusNormalClosure || ce.Reason != "graceful" {
		t.Fatalf("got code=%v reason=%q, want StatusNormalClosure/%q", ce.Code, ce.Reason, "graceful")
	}
}

func TestTruncateReason(t *testing.T) {
	cases := []struct {
		name string
		in   string
	}{
		{"empty", ""},
		{"under limit", "short reason"},
		{"exactly at limit", strings.Repeat("a", 120)},
		{"over limit", strings.Repeat("b", 200)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := truncateReason(tc.in)
			if len(got) > 120 {
				t.Fatalf("truncateReason(%d bytes) returned %d bytes, want <= 120", len(tc.in), len(got))
			}
			wantLen := len(tc.in)
			if wantLen > 120 {
				wantLen = 120
			}
			if len(got) != wantLen {
				t.Fatalf("truncateReason(%d bytes) returned %d bytes, want %d", len(tc.in), len(got), wantLen)
			}
			if got != tc.in[:len(got)] {
				t.Fatalf("truncateReason must return a PREFIX of the input, got %q", got)
			}
		})
	}
}
