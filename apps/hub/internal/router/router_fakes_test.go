package router

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	"github.com/openclaw/superlink/hub/internal/registry"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// This file holds fakes and test-only helpers shared by handshake_test.go,
// conn_test.go, transport_test.go and router_test.go. attachment_payload_test.go
// does not use any of it (it only exercises payloadText against shared
// fixtures) and is left untouched.

// --- fakePeerAuthenticator -------------------------------------------------

// verifyCall records one VerifyChallengeResponse invocation.
type verifyCall struct {
	peerID string
	nonce  []byte
	sig    []byte
}

// fakePeerAuthenticator is a configurable, call-recording PeerAuthenticator
// test double. VerifyChallengeResponse checks a REAL Ed25519 signature
// against a per-peerID public key (registered via addKey), mirroring how the
// real enrollment-backed authenticator validates proof-of-possession, so
// tests exercise genuine signature verification rather than a stub that
// always succeeds.
type fakePeerAuthenticator struct {
	mu   sync.Mutex
	keys map[string]ed25519.PublicKey

	issueErr  error
	verifyErr error

	issueCalls  []string
	verifyCalls []verifyCall
}

func newFakePeerAuthenticator() *fakePeerAuthenticator {
	return &fakePeerAuthenticator{keys: map[string]ed25519.PublicKey{}}
}

func (f *fakePeerAuthenticator) addKey(peerID string, pub ed25519.PublicKey) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.keys[peerID] = pub
}

func (f *fakePeerAuthenticator) setIssueErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.issueErr = err
}

func (f *fakePeerAuthenticator) setVerifyErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.verifyErr = err
}

func (f *fakePeerAuthenticator) IssueChallenge(_ context.Context, peerID string) (enrollment.Challenge, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.issueCalls = append(f.issueCalls, peerID)
	if f.issueErr != nil {
		return enrollment.Challenge{}, f.issueErr
	}
	nonce := make([]byte, 32)
	if _, err := rand.Read(nonce); err != nil {
		return enrollment.Challenge{}, err
	}
	return enrollment.Challenge{PeerID: peerID, Nonce: nonce, ExpiresAt: time.Now().Add(time.Minute)}, nil
}

func (f *fakePeerAuthenticator) VerifyChallengeResponse(_ context.Context, peerID string, nonce, sig []byte) error {
	f.mu.Lock()
	verifyErr := f.verifyErr
	pub := f.keys[peerID]
	f.verifyCalls = append(f.verifyCalls, verifyCall{
		peerID: peerID,
		nonce:  append([]byte(nil), nonce...),
		sig:    append([]byte(nil), sig...),
	})
	f.mu.Unlock()

	if verifyErr != nil {
		return verifyErr
	}
	if len(pub) == 0 || !ed25519.Verify(pub, nonce, sig) {
		return errors.New("fakePeerAuthenticator: signature verification failed")
	}
	return nil
}

func (f *fakePeerAuthenticator) issueCallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.issueCalls)
}

var _ PeerAuthenticator = (*fakePeerAuthenticator)(nil)

// --- fakeConversationACL ---------------------------------------------------

type authorizeCall struct {
	peerID string
	kind   protocol.MessageKind
}

type recordAnswerCall struct {
	peerID, conversationID, turnID, answer string
	attachments                            []protocol.AttachmentRef
}

type requestClarificationCall struct {
	peerID, conversationID, turnID, requestID, question string
}

// fakeConversationACL is a configurable, call-recording ConversationACL test
// double. Every field is read/written exclusively through locked methods so
// it is safe under -race for the test goroutine to configure/inspect it
// concurrently with a connection's own read-loop goroutine dispatching frames.
type fakeConversationACL struct {
	mu sync.Mutex

	authorizeErr            error
	recordAnswerErr         error
	requestClarificationErr error

	authorizeCalls            []authorizeCall
	recordAnswerCalls         []recordAnswerCall
	requestClarificationCalls []requestClarificationCall
}

func (f *fakeConversationACL) setAuthorizeErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.authorizeErr = err
}

func (f *fakeConversationACL) AuthorizePeerMessage(_ context.Context, peerID string, kind protocol.MessageKind) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.authorizeCalls = append(f.authorizeCalls, authorizeCall{peerID: peerID, kind: kind})
	return f.authorizeErr
}

func (f *fakeConversationACL) RecordPeerAnswer(_ context.Context, peerID, conversationID, turnID, answer string, attachments []protocol.AttachmentRef) (domain.Message, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.recordAnswerCalls = append(f.recordAnswerCalls, recordAnswerCall{peerID, conversationID, turnID, answer, attachments})
	if f.recordAnswerErr != nil {
		return domain.Message{}, f.recordAnswerErr
	}
	return domain.Message{ID: "msg_" + turnID, ConversationID: conversationID, TurnID: turnID}, nil
}

func (f *fakeConversationACL) RequestClarification(_ context.Context, peerID, conversationID, turnID, requestID, question string) (domain.Message, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requestClarificationCalls = append(f.requestClarificationCalls, requestClarificationCall{peerID, conversationID, turnID, requestID, question})
	if f.requestClarificationErr != nil {
		return domain.Message{}, f.requestClarificationErr
	}
	return domain.Message{ID: requestID, ConversationID: conversationID, TurnID: turnID}, nil
}

func (f *fakeConversationACL) authorizeCallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.authorizeCalls)
}

func (f *fakeConversationACL) recordAnswerCallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.recordAnswerCalls)
}

func (f *fakeConversationACL) requestClarificationCallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.requestClarificationCalls)
}

func (f *fakeConversationACL) lastRecordAnswer() recordAnswerCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.recordAnswerCalls[len(f.recordAnswerCalls)-1]
}

func (f *fakeConversationACL) lastRequestClarification() requestClarificationCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.requestClarificationCalls[len(f.requestClarificationCalls)-1]
}

var _ ConversationACL = (*fakeConversationACL)(nil)

// --- fakeDeliveryAcker ------------------------------------------------------

// ackCall records one Ack or AckByMessageID invocation; id is the
// deliveryID or messageID depending on which method was called.
type ackCall struct {
	id         string
	authPeerID string
}

// fakeDeliveryAcker is a configurable, call-recording DeliveryAcker test
// double, guarded the same way as fakeConversationACL.
type fakeDeliveryAcker struct {
	mu sync.Mutex

	ackErr            error
	ackByMessageIDErr error

	ackCalls            []ackCall
	ackByMessageIDCalls []ackCall
}

func (f *fakeDeliveryAcker) Ack(_ context.Context, deliveryID, authPeerID string) (domain.Delivery, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ackCalls = append(f.ackCalls, ackCall{deliveryID, authPeerID})
	if f.ackErr != nil {
		return domain.Delivery{}, f.ackErr
	}
	return domain.Delivery{ID: deliveryID, TargetPeerID: authPeerID}, nil
}

func (f *fakeDeliveryAcker) AckByMessageID(_ context.Context, messageID, authPeerID string) (domain.Delivery, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ackByMessageIDCalls = append(f.ackByMessageIDCalls, ackCall{messageID, authPeerID})
	if f.ackByMessageIDErr != nil {
		return domain.Delivery{}, f.ackByMessageIDErr
	}
	return domain.Delivery{MessageID: messageID, TargetPeerID: authPeerID}, nil
}

func (f *fakeDeliveryAcker) ackByMessageIDCallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.ackByMessageIDCalls)
}

func (f *fakeDeliveryAcker) lastAckByMessageID() ackCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ackByMessageIDCalls[len(f.ackByMessageIDCalls)-1]
}

var _ DeliveryAcker = (*fakeDeliveryAcker)(nil)

// --- shared test wiring -----------------------------------------------------

// discardLogger returns a logger that writes nowhere, mirroring
// internal/delivery's identical test helper.
func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// testConfig returns a Config with generous, non-interfering WSS knobs.
// Individual tests override the specific fields they want to exercise
// (MaxMessageBytes, PeerQPS/PeerBurst, ...).
func testConfig() config.Config {
	return config.Config{
		MaxMessageBytes: 65536,
		WSSReadTimeout:  5 * time.Second,
		WSSWriteTimeout: 2 * time.Second,
		WSSPingInterval: 0, // disabled; keepalive is not under test here
		PeerQPS:         1000,
		PeerBurst:       1000,
	}
}

// testRig assembles a Router's dependencies. Callers mutate the exported
// fields BEFORE calling build(), e.g. rig.Config.MaxMessageBytes = 32.
type testRig struct {
	Registry      *registry.Registry
	Auth          *fakePeerAuthenticator
	Conversations *fakeConversationACL
	Deliveries    *fakeDeliveryAcker
	Config        config.Config
	Options       Options
}

func newTestRig() *testRig {
	return &testRig{
		Registry:      registry.New(0),
		Auth:          newFakePeerAuthenticator(),
		Conversations: &fakeConversationACL{},
		Deliveries:    &fakeDeliveryAcker{},
		Config:        testConfig(),
	}
}

func (r *testRig) build(t *testing.T) *Router {
	t.Helper()
	rt, err := New(context.Background(), Dependencies{
		Registry:      r.Registry,
		Auth:          r.Auth,
		Conversations: r.Conversations,
		Deliveries:    r.Deliveries,
		Config:        r.Config,
		Logger:        discardLogger(),
		Options:       r.Options,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return rt
}

// startRouter serves rt over a real httptest.Server, closed automatically at
// test cleanup.
func startRouter(t *testing.T, rt *Router) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(rt)
	t.Cleanup(srv.Close)
	return srv
}

// dialClient dials srv with the correct SuperLink subprotocol, closing the
// connection automatically at test cleanup.
func dialClient(t *testing.T, srv *httptest.Server) *websocket.Conn {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	ws, _, err := websocket.Dial(context.Background(), wsURL, &websocket.DialOptions{
		Subprotocols: []string{Subprotocol},
	})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	return ws
}

// clientHandshake drives the real client side of the challenge/response
// handshake over ws, signing the server-issued nonce with priv. It returns a
// non-nil error if the server ever rejects the handshake (a transport error,
// or a result frame whose type is not "connected").
func clientHandshake(ctx context.Context, ws *websocket.Conn, peerID string, priv ed25519.PrivateKey) error {
	if err := writeFrame(ctx, ws, clientHello{Type: frameHello, PeerID: peerID}); err != nil {
		return err
	}
	var ch serverChallenge
	if err := readFrame(ctx, ws, &ch); err != nil {
		return err
	}
	nonce, err := base64.StdEncoding.DecodeString(ch.Nonce)
	if err != nil {
		return err
	}
	sig := ed25519.Sign(priv, nonce)
	if err := writeFrame(ctx, ws, clientProof{Type: frameProof, Signature: base64.StdEncoding.EncodeToString(sig)}); err != nil {
		return err
	}
	var res serverResult
	if err := readFrame(ctx, ws, &res); err != nil {
		return err
	}
	if res.Type != frameConnected {
		return errors.New("handshake rejected: " + res.Type + " " + res.Reason)
	}
	return nil
}

// mustHandshake is clientHandshake with a t.Fatalf on failure.
func mustHandshake(t *testing.T, ws *websocket.Conn, peerID string, priv ed25519.PrivateKey) {
	t.Helper()
	if err := clientHandshake(context.Background(), ws, peerID, priv); err != nil {
		t.Fatalf("client handshake for %s: %v", peerID, err)
	}
}

// mustWriteFrame writes env as a single text frame, failing the test on error.
func mustWriteFrame(t *testing.T, ws *websocket.Conn, env protocol.Envelope) {
	t.Helper()
	if err := writeFrame(context.Background(), ws, env); err != nil {
		t.Fatalf("write %s frame: %v", env.Type, err)
	}
}

// testEnvelope builds a minimally valid Envelope of kind, setting
// ConversationID when the kind requires one. mutate customises the fields a
// specific test cares about (MessageID, TurnID, Payload, ReplyTo, ...).
func testEnvelope(kind protocol.MessageKind, mutate func(*protocol.Envelope)) protocol.Envelope {
	env := protocol.Envelope{
		Version:   protocol.Version,
		MessageID: "msg_1",
		Type:      kind,
		Timestamp: time.Now(),
	}
	if protocol.IsConversationBound(kind) {
		env.ConversationID = "conv_1"
	}
	if mutate != nil {
		mutate(&env)
	}
	return env
}

// waitFor polls cond every 2ms until it returns true or timeout elapses,
// returning whether cond became true. Dispatch runs in the connection's own
// read-loop goroutine, concurrently with the test goroutine, so this is used
// instead of a fixed sleep to deterministically synchronise on its effects.
func waitFor(timeout time.Duration, cond func() bool) bool {
	deadline := time.Now().Add(timeout)
	for {
		if cond() {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// waitForAuthorizeCalls waits until AuthorizePeerMessage has been called at
// least n times. Because a single connection's read-loop dispatches inbound
// frames strictly one at a time, observing the Nth call proves every frame
// sent before it has already finished its ENTIRE dispatch (including any
// RecordPeerAnswer/RequestClarification/AckByMessageID side effect) — a
// deterministic alternative to sleeping when a test wants to assert that an
// EARLIER frame caused NO call to one of those methods.
func waitForAuthorizeCalls(t *testing.T, convs *fakeConversationACL, n int) {
	t.Helper()
	if !waitFor(2*time.Second, func() bool { return convs.authorizeCallCount() >= n }) {
		t.Fatalf("AuthorizePeerMessage called %d times, want >= %d", convs.authorizeCallCount(), n)
	}
}

// readExpectClose reads once from ws, bounded by a generous timeout (so a
// regression that stops the server from closing the connection fails the test
// instead of hanging the suite), and asserts the read failed with a WebSocket
// CloseError.
func readExpectClose(t *testing.T, ws *websocket.Conn) websocket.CloseError {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, err := ws.Read(ctx)
	var ce websocket.CloseError
	if !errors.As(err, &ce) {
		t.Fatalf("Read err = %v, want a websocket.CloseError", err)
	}
	return ce
}
