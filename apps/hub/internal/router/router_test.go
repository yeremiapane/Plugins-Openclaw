package router

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/openclaw/superlink/hub/internal/registry"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

func TestServeHTTPRejectsSubprotocolMismatch(t *testing.T) {
	rig := newTestRig()
	rt := rig.build(t)
	srv := startRouter(t, rt)

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	ws, _, err := websocket.Dial(context.Background(), wsURL, &websocket.DialOptions{
		Subprotocols: []string{"not-superlink"},
	})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer ws.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := ws.Read(ctx); err == nil {
		t.Fatal("read succeeded; a subprotocol mismatch must drop the connection without a close handshake")
	}
}

func TestServeHTTPConnectRegistersAndEvictsOnReconnect(t *testing.T) {
	rig := newTestRig()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rt := rig.build(t)
	srv := startRouter(t, rt)

	ws1 := dialClient(t, srv)
	mustHandshake(t, ws1, "peer_1", priv)

	if !waitFor(2*time.Second, func() bool {
		_, ok := rig.Registry.Lookup("peer_1")
		return ok
	}) {
		t.Fatal("peer_1 never appeared in the registry")
	}

	ws2 := dialClient(t, srv)
	mustHandshake(t, ws2, "peer_1", priv)

	// The fresh connection must evict (normal-closure close) the old one.
	ce := readExpectClose(t, ws1)
	if ce.Code != websocket.StatusNormalClosure {
		t.Fatalf("evicted conn close code = %v, want StatusNormalClosure", ce.Code)
	}

	if got := rig.Registry.Count(); got != 1 {
		t.Fatalf("registry Count = %d, want 1 (single live connection per peer)", got)
	}
}

func TestServeHTTPRegistryAtCapacityRejects(t *testing.T) {
	rig := newTestRig()
	rig.Registry = registry.New(1) // only one live connection allowed, ever
	pub1, priv1, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	pub2, priv2, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub1)
	rig.Auth.addKey("peer_2", pub2)
	rt := rig.build(t)
	srv := startRouter(t, rt)

	ws1 := dialClient(t, srv)
	mustHandshake(t, ws1, "peer_1", priv1)
	if !waitFor(2*time.Second, func() bool { return rig.Registry.Count() == 1 }) {
		t.Fatal("peer_1 never registered")
	}

	ws2 := dialClient(t, srv)
	// The handshake itself still succeeds: capacity is enforced at Register,
	// which happens AFTER handshake() has already written the "connected"
	// frame to the client.
	mustHandshake(t, ws2, "peer_2", priv2)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := ws2.Read(ctx); err == nil {
		t.Fatal("read succeeded; a capacity rejection must drop the connection without a close handshake")
	}
	if got := rig.Registry.Count(); got != 1 {
		t.Fatalf("registry Count = %d, want 1 (peer_2 must never have been admitted)", got)
	}
}

func TestDispatchAuthorizationGateDropsEveryKind(t *testing.T) {
	rig := newTestRig()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rig.Conversations.setAuthorizeErr(errors.New("denied: not a peer kind"))
	rt := rig.build(t)
	srv := startRouter(t, rt)

	ws := dialClient(t, srv)
	mustHandshake(t, ws, "peer_1", priv)

	frames := []protocol.Envelope{
		testEnvelope(protocol.KindAnswer, func(e *protocol.Envelope) {
			e.MessageID, e.TurnID = "m_answer", "turn_1"
			e.Payload = json.RawMessage(`{"text":"hello"}`)
		}),
		testEnvelope(protocol.KindClarificationRequest, func(e *protocol.Envelope) {
			e.MessageID, e.TurnID = "m_clarify", "turn_1"
			e.Payload = json.RawMessage(`{"text":"which one?"}`)
		}),
		testEnvelope(protocol.KindAck, func(e *protocol.Envelope) {
			e.MessageID, e.ReplyTo = "m_ack", "delivery_1"
		}),
		testEnvelope(protocol.KindHeartbeat, func(e *protocol.Envelope) {
			e.MessageID = "m_heartbeat"
		}),
	}
	for _, env := range frames {
		mustWriteFrame(t, ws, env)
	}

	// Waiting for the gate to have seen every frame guarantees (single
	// read-loop goroutine, strictly sequential dispatch) that each frame's
	// entire dispatch -- including any call it would otherwise make -- has
	// already completed.
	waitForAuthorizeCalls(t, rig.Conversations, len(frames))

	if n := rig.Conversations.recordAnswerCallCount(); n != 0 {
		t.Fatalf("RecordPeerAnswer called %d times, want 0 (authorization denied)", n)
	}
	if n := rig.Conversations.requestClarificationCallCount(); n != 0 {
		t.Fatalf("RequestClarification called %d times, want 0", n)
	}
	if n := rig.Deliveries.ackByMessageIDCallCount(); n != 0 {
		t.Fatalf("AckByMessageID called %d times, want 0", n)
	}
}

func TestDispatchRoutesAnswerToRecordPeerAnswerUsingAuthenticatedIdentity(t *testing.T) {
	rig := newTestRig()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rt := rig.build(t)
	srv := startRouter(t, rt)
	ws := dialClient(t, srv)
	mustHandshake(t, ws, "peer_1", priv)

	env := testEnvelope(protocol.KindAnswer, func(e *protocol.Envelope) {
		e.MessageID, e.TurnID = "m_answer", "turn_1"
		e.FromPeerID = "attacker_spoofed_id" // must be ignored by dispatch
		e.Payload = json.RawMessage(`{"text":"42"}`)
	})
	mustWriteFrame(t, ws, env)

	if !waitFor(2*time.Second, func() bool { return rig.Conversations.recordAnswerCallCount() == 1 }) {
		t.Fatal("RecordPeerAnswer was never called")
	}
	call := rig.Conversations.lastRecordAnswer()
	if call.peerID != "peer_1" {
		t.Fatalf("peerID = %q, want the authenticated peer_1 (NOT env.FromPeerId)", call.peerID)
	}
	if call.conversationID != "conv_1" || call.turnID != "turn_1" || call.answer != "42" {
		t.Fatalf("call = %+v, unexpected", call)
	}
}

func TestDispatchRoutesClarificationRequestToRequestClarification(t *testing.T) {
	rig := newTestRig()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rt := rig.build(t)
	srv := startRouter(t, rt)
	ws := dialClient(t, srv)
	mustHandshake(t, ws, "peer_1", priv)

	env := testEnvelope(protocol.KindClarificationRequest, func(e *protocol.Envelope) {
		e.MessageID, e.TurnID = "m_clarify", "turn_1"
		e.Payload = json.RawMessage(`{"text":"which one?"}`)
	})
	mustWriteFrame(t, ws, env)

	if !waitFor(2*time.Second, func() bool { return rig.Conversations.requestClarificationCallCount() == 1 }) {
		t.Fatal("RequestClarification was never called")
	}
	call := rig.Conversations.lastRequestClarification()
	if call.peerID != "peer_1" || call.conversationID != "conv_1" || call.turnID != "turn_1" {
		t.Fatalf("call = %+v, unexpected", call)
	}
	// requestID is the envelope's MessageID (stable across retries).
	if call.requestID != "m_clarify" {
		t.Fatalf("requestID = %q, want envelope MessageID %q", call.requestID, "m_clarify")
	}
	if call.question != "which one?" {
		t.Fatalf("question = %q, want %q", call.question, "which one?")
	}
}

func TestDispatchRoutesAckWithReplyToToAckByMessageID(t *testing.T) {
	rig := newTestRig()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rt := rig.build(t)
	srv := startRouter(t, rt)
	ws := dialClient(t, srv)
	mustHandshake(t, ws, "peer_1", priv)

	env := testEnvelope(protocol.KindAck, func(e *protocol.Envelope) {
		e.MessageID, e.ReplyTo = "m_ack", "delivery_1"
	})
	mustWriteFrame(t, ws, env)

	if !waitFor(2*time.Second, func() bool { return rig.Deliveries.ackByMessageIDCallCount() == 1 }) {
		t.Fatal("AckByMessageID was never called")
	}
	call := rig.Deliveries.lastAckByMessageID()
	if call.id != "delivery_1" || call.authPeerID != "peer_1" {
		t.Fatalf("call = %+v, want {delivery_1 peer_1}", call)
	}
}

func TestDispatchDropsAckWithoutReplyTo(t *testing.T) {
	rig := newTestRig()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rt := rig.build(t)
	srv := startRouter(t, rt)
	ws := dialClient(t, srv)
	mustHandshake(t, ws, "peer_1", priv)

	mustWriteFrame(t, ws, testEnvelope(protocol.KindAck, func(e *protocol.Envelope) {
		e.MessageID = "m_ack_empty" // ReplyTo intentionally left empty
	}))
	mustWriteFrame(t, ws, testEnvelope(protocol.KindHeartbeat, func(e *protocol.Envelope) {
		e.MessageID = "m_sentinel"
	}))
	waitForAuthorizeCalls(t, rig.Conversations, 2)

	if n := rig.Deliveries.ackByMessageIDCallCount(); n != 0 {
		t.Fatalf("AckByMessageID called %d times, want 0 (empty ReplyTo must be dropped silently)", n)
	}
}

func TestDispatchHeartbeatIsANoOp(t *testing.T) {
	rig := newTestRig()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rt := rig.build(t)
	srv := startRouter(t, rt)
	ws := dialClient(t, srv)
	mustHandshake(t, ws, "peer_1", priv)

	mustWriteFrame(t, ws, testEnvelope(protocol.KindHeartbeat, func(e *protocol.Envelope) {
		e.MessageID = "m_heartbeat"
	}))
	waitForAuthorizeCalls(t, rig.Conversations, 1)

	if n := rig.Conversations.recordAnswerCallCount(); n != 0 {
		t.Fatalf("RecordPeerAnswer called %d times, want 0", n)
	}
	if n := rig.Conversations.requestClarificationCallCount(); n != 0 {
		t.Fatalf("RequestClarification called %d times, want 0", n)
	}
	if n := rig.Deliveries.ackByMessageIDCallCount(); n != 0 {
		t.Fatalf("AckByMessageID called %d times, want 0", n)
	}
}

func TestReadLoopRejectsOversizedFrame(t *testing.T) {
	rig := newTestRig()
	rig.Config.MaxMessageBytes = 256 // comfortably above handshake frame sizes
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rt := rig.build(t)
	srv := startRouter(t, rt)
	ws := dialClient(t, srv)
	mustHandshake(t, ws, "peer_1", priv)

	big := make([]byte, 4096)
	for i := range big {
		big[i] = 'a'
	}
	if err := ws.Write(context.Background(), websocket.MessageText, big); err != nil {
		t.Fatalf("write oversized frame: %v", err)
	}

	ce := readExpectClose(t, ws)
	if ce.Code != websocket.StatusMessageTooBig {
		t.Fatalf("close code = %v, want StatusMessageTooBig", ce.Code)
	}
}

func TestReadLoopRejectsMalformedFrame(t *testing.T) {
	validHeartbeat := []byte(`{"version":1,"messageId":"m1","type":"HEARTBEAT","timestamp":"2026-01-01T00:00:00Z"}`)

	cases := []struct {
		name string
		data []byte
	}{
		{"not json", []byte("this is not json")},
		{"trailing json value", append(append([]byte{}, validHeartbeat...), []byte(`{}`)...)},
		{"unknown field", []byte(`{"version":1,"messageId":"m1","type":"HEARTBEAT","timestamp":"2026-01-01T00:00:00Z","bogus":true}`)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rig := newTestRig()
			pub, priv, err := ed25519.GenerateKey(rand.Reader)
			if err != nil {
				t.Fatalf("GenerateKey: %v", err)
			}
			rig.Auth.addKey("peer_1", pub)
			rt := rig.build(t)
			srv := startRouter(t, rt)
			ws := dialClient(t, srv)
			mustHandshake(t, ws, "peer_1", priv)

			if err := ws.Write(context.Background(), websocket.MessageText, tc.data); err != nil {
				t.Fatalf("write: %v", err)
			}

			ce := readExpectClose(t, ws)
			// Post-registration rejections go through peerConn.Close, which
			// always performs a StatusNormalClosure close (unlike the raw
			// pre-handshake ws.Close calls in ServeHTTP).
			if ce.Code != websocket.StatusNormalClosure {
				t.Fatalf("close code = %v, want StatusNormalClosure", ce.Code)
			}
			if ce.Reason != "malformed frame" {
				t.Fatalf("close reason = %q, want %q", ce.Reason, "malformed frame")
			}
		})
	}
}

func TestReadLoopRejectsInvalidEnvelope(t *testing.T) {
	rig := newTestRig()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rt := rig.build(t)
	srv := startRouter(t, rt)
	ws := dialClient(t, srv)
	mustHandshake(t, ws, "peer_1", priv)

	// Decodes fine (every field is known), but fails protocol.Validate: the
	// envelope version is unsupported.
	badVersion := []byte(`{"version":2,"messageId":"m1","type":"HEARTBEAT","timestamp":"2026-01-01T00:00:00Z"}`)
	if err := ws.Write(context.Background(), websocket.MessageText, badVersion); err != nil {
		t.Fatalf("write: %v", err)
	}

	ce := readExpectClose(t, ws)
	if ce.Code != websocket.StatusNormalClosure {
		t.Fatalf("close code = %v, want StatusNormalClosure", ce.Code)
	}
	if ce.Reason != "invalid envelope" {
		t.Fatalf("close reason = %q, want %q", ce.Reason, "invalid envelope")
	}
}

func TestReadLoopDisconnectsRateLimitedPeer(t *testing.T) {
	rig := newTestRig()
	// An effectively-single-use bucket: refills far too slowly for a second
	// frame sent immediately after the first to ever be allowed, regardless
	// of scheduling jitter in the test environment.
	rig.Config.PeerQPS = 0.0001
	rig.Config.PeerBurst = 1
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	rig.Auth.addKey("peer_1", pub)
	rt := rig.build(t)
	srv := startRouter(t, rt)
	ws := dialClient(t, srv)
	mustHandshake(t, ws, "peer_1", priv)

	mustWriteFrame(t, ws, testEnvelope(protocol.KindHeartbeat, func(e *protocol.Envelope) {
		e.MessageID = "hb_1" // consumes the single burst token
	}))
	mustWriteFrame(t, ws, testEnvelope(protocol.KindHeartbeat, func(e *protocol.Envelope) {
		e.MessageID = "hb_2" // bucket is empty: must be rejected
	}))

	ce := readExpectClose(t, ws)
	if ce.Code != websocket.StatusNormalClosure {
		t.Fatalf("close code = %v, want StatusNormalClosure", ce.Code)
	}
	if ce.Reason != "inbound rate exceeded" {
		t.Fatalf("close reason = %q, want %q", ce.Reason, "inbound rate exceeded")
	}
}
