package delivery

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// peerID is the target used by every test that does not specifically exercise
// multi-peer behaviour.
const peerID = "peer_test"

// fakeSend records one SendToPeer call.
type fakeSend struct {
	peerID string
	env    protocol.Envelope
}

// fakeTransport is a hand-rolled delivery.Transport double that records every
// SendToPeer call and can be configured to fail on demand. firstCall is
// closed exactly once, on the first SendToPeer invocation, so tests driving
// the real Run() loop can synchronize without a sleep-based poll.
type fakeTransport struct {
	mu        sync.Mutex
	sendErr   error
	calls     []fakeSend
	once      sync.Once
	firstCall chan struct{}
}

func newFakeTransport() *fakeTransport {
	return &fakeTransport{firstCall: make(chan struct{})}
}

func (f *fakeTransport) SendToPeer(_ context.Context, peerID string, env protocol.Envelope) error {
	f.mu.Lock()
	f.calls = append(f.calls, fakeSend{peerID: peerID, env: env})
	err := f.sendErr
	f.mu.Unlock()
	f.once.Do(func() { close(f.firstCall) })
	return err
}

func (f *fakeTransport) setErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sendErr = err
}

func (f *fakeTransport) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func (f *fakeTransport) lastCall() fakeSend {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls[len(f.calls)-1]
}

func (f *fakeTransport) allCalls() []fakeSend {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]fakeSend, len(f.calls))
	copy(out, f.calls)
	return out
}

var _ Transport = (*fakeTransport)(nil)

// baseConfig returns the delivery-relevant config fields with generous,
// explicit values; individual tests override exactly the field they exercise.
func baseConfig() config.Config {
	return config.Config{
		MaxMessageBytes:          65536,
		MaxMessageBodyBytes:      16384,
		DeliveryRetryBaseBackoff: time.Second,
		DeliveryRetryMaxBackoff:  5 * time.Minute,
		DeliveryMaxAttempts:      10,
		DeliveryAckTimeout:       30 * time.Second,
	}
}

// newFixture wires a real inmem store, a manual clock, a fakeTransport and a
// Service with deterministic (no-jitter) backoff, following this rebuild's
// bias toward real small collaborators over hand-rolled fakes.
func newFixture(t *testing.T, cfg config.Config) (*Service, *inmem.Store, *fakeTransport, *domain.ManualClock) {
	t.Helper()
	st := inmem.New()
	clk := domain.NewManualClock(time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC))
	tr := newFakeTransport()
	svc, err := New(Options{
		Store:     st,
		Transport: tr,
		Clock:     clk,
		Config:    cfg,
		Logger:    discardLogger(),
		Jitter:    NoJitter,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return svc, st, tr, clk
}

// newQuestionMessage builds an unsaved, valid owner->peer QUESTION message
// with fresh conversation/turn/message ids, ready for Service.Enqueue.
func newQuestionMessage(body string) domain.Message {
	convID := domain.NewID(domain.PrefixConversation)
	turnID := domain.NewID(domain.PrefixTurn)
	return domain.Message{
		ID:             domain.NewID(domain.PrefixMessage),
		ConversationID: convID,
		TurnID:         turnID,
		Kind:           string(protocol.KindQuestion),
		BodyJSON:       json.RawMessage(fmt.Sprintf(`{"text":%q}`, body)),
		IdempotencyKey: "q:" + turnID,
	}
}

// --- New() ---

func TestNewRequiresStoreAndTransport(t *testing.T) {
	st := inmem.New()
	tr := newFakeTransport()
	cases := []struct {
		name string
		opts Options
	}{
		{"missing store", Options{Transport: tr}},
		{"missing transport", Options{Store: st}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := New(tc.opts); err == nil {
				t.Fatalf("New(): expected an error, got nil")
			}
		})
	}
}

func TestNewAppliesDefaults(t *testing.T) {
	st := inmem.New()
	tr := newFakeTransport()
	svc, err := New(Options{Store: st, Transport: tr})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if svc.batch != defaultClaimBatchLimit {
		t.Errorf("batch = %d, want %d", svc.batch, defaultClaimBatchLimit)
	}
	if svc.poll != defaultPollInterval {
		t.Errorf("poll = %v, want %v", svc.poll, defaultPollInterval)
	}
	if svc.ackTimeout != defaultAckTimeout {
		t.Errorf("ackTimeout = %v, want %v", svc.ackTimeout, defaultAckTimeout)
	}
	if svc.clock == nil || svc.log == nil || svc.jitter == nil {
		t.Fatalf("expected non-nil clock/log/jitter defaults")
	}
}

func TestNewHonoursExplicitOptions(t *testing.T) {
	st := inmem.New()
	tr := newFakeTransport()
	clk := domain.NewManualClock(time.Now())
	svc, err := New(Options{
		Store:           st,
		Transport:       tr,
		Clock:           clk,
		Config:          config.Config{DeliveryAckTimeout: 5 * time.Second},
		ClaimBatchLimit: 7,
		PollInterval:    3 * time.Second,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if svc.batch != 7 {
		t.Errorf("batch = %d, want 7", svc.batch)
	}
	if svc.poll != 3*time.Second {
		t.Errorf("poll = %v, want 3s", svc.poll)
	}
	if svc.ackTimeout != 5*time.Second {
		t.Errorf("ackTimeout = %v, want 5s", svc.ackTimeout)
	}
	if svc.clock != clk {
		t.Errorf("clock override was not applied")
	}
}

// --- Enqueue ---

func TestEnqueueCreatesPendingDelivery(t *testing.T) {
	svc, st, _, clk := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")

	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if want := DeliveryIDForMessage(msg.ID); d.ID != want {
		t.Errorf("delivery id = %q, want %q", d.ID, want)
	}
	if d.MessageID != msg.ID {
		t.Errorf("messageId = %q, want %q", d.MessageID, msg.ID)
	}
	if d.TargetPeerID != peerID {
		t.Errorf("targetPeerId = %q, want %q", d.TargetPeerID, peerID)
	}
	if d.State != domain.DeliveryPending {
		t.Errorf("state = %q, want %q", d.State, domain.DeliveryPending)
	}
	if d.AttemptCount != 0 {
		t.Errorf("attemptCount = %d, want 0", d.AttemptCount)
	}
	if d.NextAttemptAt == nil || !d.NextAttemptAt.Equal(clk.Now()) {
		t.Errorf("nextAttemptAt = %v, want %v", d.NextAttemptAt, clk.Now())
	}
	if !d.CreatedAt.Equal(clk.Now()) {
		t.Errorf("createdAt = %v, want %v", d.CreatedAt, clk.Now())
	}
	if svc.ExecState(d.ID) != ExecReceived {
		t.Errorf("ExecState = %q, want %q", svc.ExecState(d.ID), ExecReceived)
	}

	stored, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if stored.State != domain.DeliveryPending || stored.MessageID != msg.ID {
		t.Errorf("durably stored delivery = %+v, want it to match the returned row", stored)
	}
}

func TestEnqueueValidation(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(msg *domain.Message, target *string)
	}{
		{"empty message id", func(m *domain.Message, _ *string) { m.ID = "" }},
		{"empty idempotency key", func(m *domain.Message, _ *string) { m.IdempotencyKey = "" }},
		{"empty target peer", func(_ *domain.Message, p *string) { *p = "" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc, _, _, _ := newFixture(t, baseConfig())
			msg := newQuestionMessage("hi")
			target := peerID
			tc.mutate(&msg, &target)
			if _, err := svc.Enqueue(context.Background(), msg, target); !errors.Is(err, domain.ErrValidation) {
				t.Fatalf("Enqueue error = %v, want wrapping ErrValidation", err)
			}
		})
	}
}

func TestEnqueueRejectsOversizedBody(t *testing.T) {
	cfg := baseConfig()
	cfg.MaxMessageBodyBytes = 8
	svc, _, _, _ := newFixture(t, cfg)
	msg := newQuestionMessage("this body is definitely too long for the cap")

	if _, err := svc.Enqueue(context.Background(), msg, peerID); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("Enqueue error = %v, want wrapping ErrValidation", err)
	}
}

// TestEnqueueIsIdempotentOnDuplicateMessage covers the outbox idempotency
// contract: re-enqueuing the exact same message (same id, same idempotency
// key) must return the original delivery row rather than erroring or
// creating a second one.
func TestEnqueueIsIdempotentOnDuplicateMessage(t *testing.T) {
	svc, _, _, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")

	first, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("first Enqueue: %v", err)
	}
	second, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("second Enqueue: %v", err)
	}
	if first.ID != second.ID {
		t.Errorf("delivery id changed across retries: %q vs %q", first.ID, second.ID)
	}
	if second.State != domain.DeliveryPending || second.AttemptCount != 0 {
		t.Errorf("duplicate enqueue mutated the row: %+v", second)
	}
}

// --- Ack / AckByMessageID ---

func TestAckMarksDeliveredAndIsIdempotent(t *testing.T) {
	svc, st, _, clk := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	acked, err := svc.Ack(context.Background(), d.ID, peerID)
	if err != nil {
		t.Fatalf("Ack: %v", err)
	}
	if acked.State != domain.DeliveryAcked {
		t.Errorf("state = %q, want %q", acked.State, domain.DeliveryAcked)
	}
	if acked.AckedAt == nil || !acked.AckedAt.Equal(clk.Now()) {
		t.Errorf("ackedAt = %v, want %v", acked.AckedAt, clk.Now())
	}
	if svc.ExecState(d.ID) != ExecCompleted {
		t.Errorf("ExecState = %q, want %q", svc.ExecState(d.ID), ExecCompleted)
	}

	// A second ack for the same delivery must not error or change state.
	again, err := svc.Ack(context.Background(), d.ID, peerID)
	if err != nil {
		t.Fatalf("second Ack: %v", err)
	}
	if again.State != domain.DeliveryAcked || again.AckedAt == nil || !again.AckedAt.Equal(*acked.AckedAt) {
		t.Errorf("second ack changed the delivery: %+v", again)
	}

	stored, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if stored.State != domain.DeliveryAcked {
		t.Errorf("stored state = %q, want %q", stored.State, domain.DeliveryAcked)
	}
}

func TestAckRejectsWrongPeer(t *testing.T) {
	svc, st, _, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	if _, err := svc.Ack(context.Background(), d.ID, "someone-else"); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("Ack by wrong peer: err = %v, want wrapping ErrUnauthorized", err)
	}
	stored, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if stored.State != domain.DeliveryPending {
		t.Errorf("state changed after a denied ack: %q", stored.State)
	}
}

func TestAckRejectsEmptyAuthPeer(t *testing.T) {
	svc, _, _, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := svc.Ack(context.Background(), d.ID, ""); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("Ack with empty auth peer: err = %v, want wrapping ErrUnauthorized", err)
	}
}

func TestAckOnDeadLetteredDeliveryFails(t *testing.T) {
	svc, st, _, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if err := st.Deliveries().DeadLetter(context.Background(), d.ID, ReasonMaxAttempts); err != nil {
		t.Fatalf("seed dead letter: %v", err)
	}

	if _, err := svc.Ack(context.Background(), d.ID, peerID); !errors.Is(err, domain.ErrInvalidState) {
		t.Fatalf("Ack on dead-lettered delivery: err = %v, want wrapping ErrInvalidState", err)
	}
}

func TestAckOnUnknownDeliveryNotFound(t *testing.T) {
	svc, _, _, _ := newFixture(t, baseConfig())
	if _, err := svc.Ack(context.Background(), "del_doesnotexist", peerID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("Ack on unknown delivery: err = %v, want wrapping ErrNotFound", err)
	}
}

func TestAckByMessageIDDelegatesToAck(t *testing.T) {
	svc, _, _, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	acked, err := svc.AckByMessageID(context.Background(), msg.ID, peerID)
	if err != nil {
		t.Fatalf("AckByMessageID: %v", err)
	}
	if acked.ID != d.ID || acked.State != domain.DeliveryAcked {
		t.Errorf("AckByMessageID result = %+v", acked)
	}
}

// --- ReconcileUnknown / IsBlocked ---

func TestReconcileUnknownQuarantinesInFlightDelivery(t *testing.T) {
	svc, st, _, clk := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := st.Deliveries().ClaimDue(context.Background(), clk.Now(), 10); err != nil {
		t.Fatalf("ClaimDue: %v", err)
	}

	reconciled, err := svc.ReconcileUnknown(context.Background(), d.ID, "peer_crashed_mid_turn")
	if err != nil {
		t.Fatalf("ReconcileUnknown: %v", err)
	}
	if !reconciled.Quarantined {
		t.Errorf("Quarantined = false, want true")
	}
	if reconciled.ExecState != string(ExecUnknown) {
		t.Errorf("execState = %q, want %q", reconciled.ExecState, ExecUnknown)
	}
	if !svc.IsBlocked(d.ID) {
		t.Errorf("IsBlocked = false, want true")
	}
	if svc.ExecState(d.ID) != ExecUnknown {
		t.Errorf("ExecState() = %q, want %q", svc.ExecState(d.ID), ExecUnknown)
	}

	stored, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if !stored.Quarantined {
		t.Errorf("stored Quarantined = false, want true")
	}
}

func TestReconcileUnknownDefaultsReason(t *testing.T) {
	svc, st, _, clk := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := st.Deliveries().ClaimDue(context.Background(), clk.Now(), 10); err != nil {
		t.Fatalf("ClaimDue: %v", err)
	}

	if _, err := svc.ReconcileUnknown(context.Background(), d.ID, ""); err != nil {
		t.Fatalf("ReconcileUnknown: %v", err)
	}
	stored, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if stored.LastError != ReasonReconcileUnknown {
		t.Errorf("lastError = %q, want %q", stored.LastError, ReasonReconcileUnknown)
	}
}

func TestReconcileUnknownRejectsNonInFlight(t *testing.T) {
	svc, _, _, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID) // still pending, never claimed
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := svc.ReconcileUnknown(context.Background(), d.ID, "x"); !errors.Is(err, domain.ErrInvalidState) {
		t.Fatalf("ReconcileUnknown on pending delivery: err = %v, want wrapping ErrInvalidState", err)
	}
}

func TestReconcileUnknownNotFound(t *testing.T) {
	svc, _, _, _ := newFixture(t, baseConfig())
	if _, err := svc.ReconcileUnknown(context.Background(), "del_missing", "x"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("ReconcileUnknown on missing delivery: err = %v, want wrapping ErrNotFound", err)
	}
}

// --- DeliveryIDForMessage ---

func TestDeliveryIDForMessageIsDeterministicAndPrefixed(t *testing.T) {
	id1 := DeliveryIDForMessage("msg_abc")
	id2 := DeliveryIDForMessage("msg_abc")
	if id1 != id2 {
		t.Errorf("DeliveryIDForMessage not deterministic: %q vs %q", id1, id2)
	}
	if !strings.HasPrefix(id1, domain.PrefixDelivery+"_") {
		t.Errorf("DeliveryIDForMessage(%q) = %q, want prefix %q", "msg_abc", id1, domain.PrefixDelivery+"_")
	}
	if other := DeliveryIDForMessage("msg_xyz"); other == id1 {
		t.Errorf("DeliveryIDForMessage collided for distinct inputs")
	}
}

// --- backoff / jitter ---

func TestBackoffCapsExponentialGrowthWithoutJitter(t *testing.T) {
	svc, _, _, _ := newFixture(t, config.Config{
		DeliveryRetryBaseBackoff: time.Second,
		DeliveryRetryMaxBackoff:  10 * time.Second,
	})
	cases := []struct {
		attempt int
		want    time.Duration
	}{
		{1, 1 * time.Second},
		{2, 2 * time.Second},
		{3, 4 * time.Second},
		{4, 8 * time.Second},
		{5, 10 * time.Second}, // capped
		{6, 10 * time.Second}, // stays capped
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("attempt=%d", tc.attempt), func(t *testing.T) {
			if got := svc.backoff(tc.attempt); got != tc.want {
				t.Errorf("backoff(%d) = %v, want %v", tc.attempt, got, tc.want)
			}
		})
	}
}

func TestBackoffDefaultsWhenConfigZero(t *testing.T) {
	svc, _, _, _ := newFixture(t, config.Config{}) // zero-value backoff config
	if got := svc.backoff(1); got != time.Second {
		t.Errorf("backoff(1) with zero config = %v, want the 1s default base", got)
	}
}

func TestNoJitterReturnsInputUnchanged(t *testing.T) {
	for _, d := range []time.Duration{0, time.Second, -time.Second} {
		if got := NoJitter(d); got != d {
			t.Errorf("NoJitter(%v) = %v, want unchanged", d, got)
		}
	}
}

func TestEqualJitterStaysWithinBounds(t *testing.T) {
	j := EqualJitter(rand.New(rand.NewSource(1)))
	for _, d := range []time.Duration{0, 1, 2 * time.Second, 10 * time.Second} {
		got := j(d)
		switch {
		case d <= 0:
			if got != 0 {
				t.Errorf("EqualJitter(%v) = %v, want 0", d, got)
			}
		case d/2 <= 0:
			if got != d {
				t.Errorf("EqualJitter(%v) = %v, want %v unchanged (too small to jitter)", d, got, d)
			}
		default:
			half := d / 2
			if got < half || got >= d {
				t.Errorf("EqualJitter(%v) = %v, want in [%v, %v)", d, got, half, d)
			}
		}
	}
}
