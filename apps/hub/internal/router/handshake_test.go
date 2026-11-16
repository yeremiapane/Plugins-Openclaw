package router

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// handshakeResult captures the outcome of a single rt.handshake call,
// delivered over a channel so the test goroutine can assert on it without
// racing the HTTP handler goroutine that ran it.
type handshakeResult struct {
	peerID string
	err    error
}

// serveHandshakeOnly spins up a server that runs ONLY rt.handshake over each
// accepted connection, skipping ServeHTTP's registry/readLoop machinery. This
// isolates handshake.go's challenge/response logic so each test case does not
// also have to drive (or care about) post-handshake dispatch.
//
// context.Background() is used as the base, not r.Context(): per
// websocket.Accept's doc, using the request context after Accept (which
// hijacks the connection) can misbehave.
func serveHandshakeOnly(t *testing.T, rt *Router) (*httptest.Server, <-chan handshakeResult) {
	t.Helper()
	results := make(chan handshakeResult, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{Subprotocol}})
		if err != nil {
			return
		}
		defer ws.CloseNow()
		peerID, hErr := rt.handshake(context.Background(), ws)
		results <- handshakeResult{peerID: peerID, err: hErr}
	}))
	t.Cleanup(srv.Close)
	return srv, results
}

// recvHandshakeResult waits for a handshake outcome, bounded so a regression
// that makes the server hang fails the test instead of the whole suite.
func recvHandshakeResult(t *testing.T, results <-chan handshakeResult) handshakeResult {
	t.Helper()
	select {
	case r := <-results:
		return r
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for handshake result")
		return handshakeResult{}
	}
}

func TestHandshakeValidRoundTrip(t *testing.T) {
	rig := newTestRig()
	rig.Options.HandshakeTimeout = 2 * time.Second
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rt := rig.build(t)

	srv, results := serveHandshakeOnly(t, rt)
	ws := dialClient(t, srv)

	if err := clientHandshake(context.Background(), ws, "peer_1", priv); err != nil {
		t.Fatalf("client handshake: %v", err)
	}

	res := recvHandshakeResult(t, results)
	if res.err != nil {
		t.Fatalf("handshake() err = %v, want nil", res.err)
	}
	if res.peerID != "peer_1" {
		t.Fatalf("peerID = %q, want %q", res.peerID, "peer_1")
	}
	if got := rig.Auth.issueCallCount(); got != 1 {
		t.Fatalf("IssueChallenge calls = %d, want 1", got)
	}
}

func TestHandshakeMalformedHello(t *testing.T) {
	cases := []struct {
		name  string
		hello clientHello
	}{
		{"empty peer id", clientHello{Type: frameHello, PeerID: ""}},
		{"oversized peer id", clientHello{Type: frameHello, PeerID: strings.Repeat("a", protocol.MaxIDLen+1)}},
		{"wrong type", clientHello{Type: "bogus", PeerID: "peer_1"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rig := newTestRig()
			rig.Options.HandshakeTimeout = 2 * time.Second
			rt := rig.build(t)
			srv, results := serveHandshakeOnly(t, rt)
			ws := dialClient(t, srv)

			if err := writeFrame(context.Background(), ws, tc.hello); err != nil {
				t.Fatalf("write hello: %v", err)
			}

			res := recvHandshakeResult(t, results)
			if res.err == nil || !errors.Is(res.err, errHandshake) {
				t.Fatalf("err = %v, want errHandshake", res.err)
			}
			if rig.Auth.issueCallCount() != 0 {
				t.Fatalf("IssueChallenge must not be called for a malformed hello")
			}
		})
	}
}

func TestHandshakeIssueChallengeFailure(t *testing.T) {
	rig := newTestRig()
	rig.Options.HandshakeTimeout = 2 * time.Second
	rig.Auth.setIssueErr(errors.New("enrollment: denied"))
	rt := rig.build(t)
	srv, results := serveHandshakeOnly(t, rt)
	ws := dialClient(t, srv)

	if err := writeFrame(context.Background(), ws, clientHello{Type: frameHello, PeerID: "peer_1"}); err != nil {
		t.Fatalf("write hello: %v", err)
	}

	res := recvHandshakeResult(t, results)
	if res.err == nil || !errors.Is(res.err, errHandshake) {
		t.Fatalf("err = %v, want errHandshake", res.err)
	}
	// The real denial reason must never reach the wire.
	if strings.Contains(res.err.Error(), "enrollment: denied") {
		t.Fatalf("err leaked the internal denial reason: %v", res.err)
	}
}

func TestHandshakeMalformedProof(t *testing.T) {
	cases := []struct {
		name  string
		proof clientProof
	}{
		{"wrong type", clientProof{Type: "bogus", Signature: base64.StdEncoding.EncodeToString([]byte("sig"))}},
		{"bad base64", clientProof{Type: frameProof, Signature: "not-valid-base64!!"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rig := newTestRig()
			rig.Options.HandshakeTimeout = 2 * time.Second
			pub, _, err := ed25519.GenerateKey(rand.Reader)
			if err != nil {
				t.Fatalf("GenerateKey: %v", err)
			}
			rig.Auth.addKey("peer_1", pub)
			rt := rig.build(t)
			srv, results := serveHandshakeOnly(t, rt)
			ws := dialClient(t, srv)
			ctx := context.Background()

			if err := writeFrame(ctx, ws, clientHello{Type: frameHello, PeerID: "peer_1"}); err != nil {
				t.Fatalf("write hello: %v", err)
			}
			var ch serverChallenge
			if err := readFrame(ctx, ws, &ch); err != nil {
				t.Fatalf("read challenge: %v", err)
			}
			if err := writeFrame(ctx, ws, tc.proof); err != nil {
				t.Fatalf("write proof: %v", err)
			}

			res := recvHandshakeResult(t, results)
			if res.err == nil || !errors.Is(res.err, errHandshake) {
				t.Fatalf("err = %v, want errHandshake", res.err)
			}
		})
	}
}

func TestHandshakeVerifyChallengeResponseFailure(t *testing.T) {
	rig := newTestRig()
	rig.Options.HandshakeTimeout = 2 * time.Second
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rig.Auth.setVerifyErr(errors.New("nonce expired"))
	rt := rig.build(t)
	srv, results := serveHandshakeOnly(t, rt)
	ws := dialClient(t, srv)

	// A genuinely valid signature is used; VerifyChallengeResponse is forced
	// to fail regardless, proving the router trusts ONLY what Auth decides.
	if err := clientHandshake(context.Background(), ws, "peer_1", priv); err == nil {
		t.Fatal("clientHandshake: want an error (server-side verify is forced to fail)")
	}

	res := recvHandshakeResult(t, results)
	if res.err == nil || !errors.Is(res.err, errHandshake) {
		t.Fatalf("err = %v, want errHandshake", res.err)
	}
}

func TestHandshakeTimeout(t *testing.T) {
	rig := newTestRig()
	rig.Options.HandshakeTimeout = 50 * time.Millisecond
	rt := rig.build(t)
	srv, results := serveHandshakeOnly(t, rt)
	_ = dialClient(t, srv) // connect, then never send a hello

	start := time.Now()
	res := recvHandshakeResult(t, results)
	elapsed := time.Since(start)

	if res.err == nil || !errors.Is(res.err, errHandshake) {
		t.Fatalf("err = %v, want errHandshake", res.err)
	}
	// Generous upper bound: proves the configured 50ms timeout was honoured
	// rather than falling back to the 10s default.
	if elapsed > 2*time.Second {
		t.Fatalf("handshake took %v to time out, want well under 2s", elapsed)
	}
}
