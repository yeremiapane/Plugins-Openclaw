package router

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/registry"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// fakeConn is a minimal, call-recording registry.Conn test double. It avoids
// the overhead of a live WSS socket: transport_test.go only needs something
// the registry can hold and that records what Transport sends to it.
type fakeConn struct {
	mu      sync.Mutex
	peerID  string
	sendErr error
	sent    []protocol.Envelope
}

func newFakeConn(peerID string) *fakeConn { return &fakeConn{peerID: peerID} }

func (f *fakeConn) PeerID() string { return f.peerID }

func (f *fakeConn) Send(_ context.Context, env protocol.Envelope) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sendErr != nil {
		return f.sendErr
	}
	f.sent = append(f.sent, env)
	return nil
}

func (f *fakeConn) Close(string) {}
func (f *fakeConn) CloseNow()    {}

func (f *fakeConn) setSendErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sendErr = err
}

func (f *fakeConn) sentEnvelopes() []protocol.Envelope {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]protocol.Envelope(nil), f.sent...)
}

var _ registry.Conn = (*fakeConn)(nil)

func TestSendToPeerReturnsErrPeerNotConnected(t *testing.T) {
	reg := registry.New(0)
	tr := NewTransport(reg)
	env := protocol.Envelope{Version: protocol.Version, MessageID: "m1", Type: protocol.KindHeartbeat, Timestamp: time.Now()}

	err := tr.SendToPeer(context.Background(), "peer_missing", env)
	if !errors.Is(err, ErrPeerNotConnected) {
		t.Fatalf("err = %v, want ErrPeerNotConnected", err)
	}
}

func TestSendToPeerWritesToTheRegisteredConnection(t *testing.T) {
	reg := registry.New(0)
	conn := newFakeConn("peer_1")
	if _, ok := reg.Register(conn); !ok {
		t.Fatalf("Register: want ok=true")
	}
	tr := NewTransport(reg)
	env := protocol.Envelope{
		Version: protocol.Version, MessageID: "m1", Type: protocol.KindQuestion,
		ConversationID: "conv_1", Timestamp: time.Now(),
	}

	if err := tr.SendToPeer(context.Background(), "peer_1", env); err != nil {
		t.Fatalf("SendToPeer: %v", err)
	}

	sent := conn.sentEnvelopes()
	if len(sent) != 1 {
		t.Fatalf("sent %d envelopes, want 1", len(sent))
	}
	if sent[0].MessageID != "m1" || sent[0].ConversationID != "conv_1" {
		t.Fatalf("sent envelope = %+v, unexpected", sent[0])
	}
}

func TestSendToPeerPropagatesConnSendError(t *testing.T) {
	reg := registry.New(0)
	conn := newFakeConn("peer_1")
	conn.setSendErr(errors.New("boom"))
	reg.Register(conn)
	tr := NewTransport(reg)
	env := protocol.Envelope{Version: protocol.Version, MessageID: "m1", Type: protocol.KindHeartbeat, Timestamp: time.Now()}

	err := tr.SendToPeer(context.Background(), "peer_1", env)
	if err == nil || err.Error() != "boom" {
		t.Fatalf("err = %v, want the underlying Conn.Send error verbatim", err)
	}
}

func TestSendToPeerDoesNotFallBackAfterRemoval(t *testing.T) {
	reg := registry.New(0)
	conn := newFakeConn("peer_1")
	reg.Register(conn)
	reg.Remove("peer_1", conn)
	tr := NewTransport(reg)
	env := protocol.Envelope{Version: protocol.Version, MessageID: "m1", Type: protocol.KindHeartbeat, Timestamp: time.Now()}

	err := tr.SendToPeer(context.Background(), "peer_1", env)
	if !errors.Is(err, ErrPeerNotConnected) {
		t.Fatalf("err = %v, want ErrPeerNotConnected once the connection is removed", err)
	}
}
