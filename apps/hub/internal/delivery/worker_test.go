package delivery

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// errPeerUnreachable stands in for router.ErrPeerNotConnected. dispatchOne
// does not special-case that sentinel (or any other SendToPeer error): every
// transport failure is treated identically via ReasonTransportError, so a
// locally-defined error exercises the exact same code path. It is defined
// here rather than importing internal/router because router imports this
// package (internal/delivery) for the Transport interface; importing router
// back from a delivery test file would create an import cycle.
var errPeerUnreachable = errors.New("fake transport: peer not connected")

// seedDelivery inserts a delivery row directly into st, bypassing
// Service.Enqueue, so low-level dispatch tests can control fields (attempt
// count, message id, state) precisely.
func seedDelivery(t *testing.T, st *inmem.Store, d domain.Delivery) domain.Delivery {
	t.Helper()
	got, err := st.Deliveries().Enqueue(context.Background(), d)
	if err != nil {
		t.Fatalf("seed delivery: %v", err)
	}
	return got
}

// --- RunOnce happy path ---

func TestRunOnceDispatchesPendingDeliveries(t *testing.T) {
	svc, st, tr, clk := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	n, err := svc.RunOnce(context.Background())
	if err != nil {
		t.Fatalf("RunOnce: %v", err)
	}
	if n != 1 {
		t.Fatalf("RunOnce claimed = %d, want 1", n)
	}
	if tr.callCount() != 1 {
		t.Fatalf("transport calls = %d, want 1", tr.callCount())
	}
	sent := tr.lastCall()
	if sent.peerID != peerID {
		t.Errorf("sent to peer %q, want %q", sent.peerID, peerID)
	}
	if sent.env.MessageID != msg.ID || sent.env.ConversationID != msg.ConversationID ||
		sent.env.TurnID != msg.TurnID || sent.env.TargetPeerID != peerID ||
		sent.env.Type != protocol.KindQuestion {
		t.Errorf("sent envelope = %+v, want it to mirror message %+v", sent.env, msg)
	}
	if string(sent.env.Payload) != string(msg.BodyJSON) {
		t.Errorf("sent payload = %s, want %s", sent.env.Payload, msg.BodyJSON)
	}

	stored, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if stored.State != domain.DeliveryInFlight {
		t.Errorf("state = %q, want %q", stored.State, domain.DeliveryInFlight)
	}
	if stored.ExecState != string(ExecRunning) {
		t.Errorf("execState = %q, want %q", stored.ExecState, ExecRunning)
	}
	wantDeadline := clk.Now().Add(svc.ackTimeout)
	if stored.AckDeadlineAt == nil || !stored.AckDeadlineAt.Equal(wantDeadline) {
		t.Errorf("ackDeadlineAt = %v, want %v", stored.AckDeadlineAt, wantDeadline)
	}
	if svc.ExecState(d.ID) != ExecRunning {
		t.Errorf("in-memory ExecState = %q, want %q", svc.ExecState(d.ID), ExecRunning)
	}

	// A second immediate cycle finds nothing left due: the row is in_flight
	// awaiting an ack, not claimable again until it times out.
	n2, err := svc.RunOnce(context.Background())
	if err != nil {
		t.Fatalf("second RunOnce: %v", err)
	}
	if n2 != 0 {
		t.Fatalf("second RunOnce claimed = %d, want 0", n2)
	}
}

func TestDispatchedDeliveryCanBeAcked(t *testing.T) {
	svc, st, _, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := svc.RunOnce(context.Background()); err != nil {
		t.Fatalf("RunOnce: %v", err)
	}

	acked, err := svc.Ack(context.Background(), d.ID, peerID)
	if err != nil {
		t.Fatalf("Ack: %v", err)
	}
	if acked.State != domain.DeliveryAcked {
		t.Errorf("state = %q, want %q", acked.State, domain.DeliveryAcked)
	}

	stored, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if stored.AckDeadlineAt != nil {
		t.Errorf("ackDeadlineAt = %v, want cleared after ack", stored.AckDeadlineAt)
	}
}

// TestTransportErrorRetriesWithDeterministicBackoff drives retry/backoff
// timing entirely through a ManualClock: no real sleeps. A transport failure
// (standing in for ErrPeerNotConnected) must leave the row claimable again
// later (back to pending, with an incremented attempt count and a future
// NextAttemptAt), not dead-lettered and not stuck in_flight.
func TestTransportErrorRetriesWithDeterministicBackoff(t *testing.T) {
	cfg := baseConfig()
	cfg.DeliveryRetryBaseBackoff = time.Second
	cfg.DeliveryRetryMaxBackoff = time.Minute
	cfg.DeliveryMaxAttempts = 5
	svc, st, tr, clk := newFixture(t, cfg)
	tr.setErr(errPeerUnreachable)

	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	if _, err := svc.RunOnce(context.Background()); err != nil {
		t.Fatalf("RunOnce #1: %v", err)
	}
	stored, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if stored.State != domain.DeliveryPending {
		t.Fatalf("after a failed send, state = %q, want pending (claimable for retry)", stored.State)
	}
	if stored.AttemptCount != 1 {
		t.Fatalf("attemptCount = %d, want 1", stored.AttemptCount)
	}
	if stored.LastError != ReasonTransportError {
		t.Fatalf("lastError = %q, want %q", stored.LastError, ReasonTransportError)
	}
	wantNext := clk.Now().Add(time.Second) // backoff(1) == base, no jitter
	if stored.NextAttemptAt == nil || !stored.NextAttemptAt.Equal(wantNext) {
		t.Fatalf("nextAttemptAt = %v, want %v", stored.NextAttemptAt, wantNext)
	}

	// Too early: a cycle before the backoff elapses must not re-claim it.
	n, err := svc.RunOnce(context.Background())
	if err != nil {
		t.Fatalf("RunOnce #2 (too early): %v", err)
	}
	if n != 0 {
		t.Fatalf("RunOnce #2 claimed = %d, want 0 before backoff elapses", n)
	}
	if tr.callCount() != 1 {
		t.Fatalf("transport calls = %d, want 1 (no premature retry)", tr.callCount())
	}

	// Advance exactly to the scheduled retry time and dispatch again.
	clk.Advance(time.Second)
	if _, err := svc.RunOnce(context.Background()); err != nil {
		t.Fatalf("RunOnce #3: %v", err)
	}
	if tr.callCount() != 2 {
		t.Fatalf("transport calls = %d, want 2 after the due retry", tr.callCount())
	}
	stored, err = st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if stored.AttemptCount != 2 {
		t.Fatalf("attemptCount = %d, want 2", stored.AttemptCount)
	}
	wantNext2 := clk.Now().Add(2 * time.Second) // backoff(2) == base*2, no jitter
	if stored.NextAttemptAt == nil || !stored.NextAttemptAt.Equal(wantNext2) {
		t.Fatalf("nextAttemptAt = %v, want %v", stored.NextAttemptAt, wantNext2)
	}

	// Let the transport start succeeding; the next due cycle dispatches cleanly.
	tr.setErr(nil)
	clk.Advance(2 * time.Second)
	if _, err := svc.RunOnce(context.Background()); err != nil {
		t.Fatalf("RunOnce #4: %v", err)
	}
	stored, err = st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if stored.State != domain.DeliveryInFlight || stored.ExecState != string(ExecRunning) {
		t.Fatalf("after recovery, delivery = %+v, want in_flight/RUNNING", stored)
	}
}

// --- scheduleRetryOrDeadLetter / deadLetter (direct, unit-level) ---

func TestScheduleRetryDeadLettersAtMaxAttempts(t *testing.T) {
	cfg := baseConfig()
	cfg.DeliveryMaxAttempts = 3
	svc, st, _, _ := newFixture(t, cfg)
	msg := newQuestionMessage("hello")
	stored, _, err := st.Messages().InsertMessageIdempotent(context.Background(), msg)
	if err != nil {
		t.Fatalf("seed message: %v", err)
	}
	d := seedDelivery(t, st, domain.Delivery{
		ID: DeliveryIDForMessage(stored.ID), MessageID: stored.ID, TargetPeerID: peerID,
		State: domain.DeliveryInFlight, AttemptCount: 2, // one more failure reaches the cap
	})

	svc.scheduleRetryOrDeadLetter(context.Background(), d, ReasonTransportError)

	got, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if got.State != domain.DeliveryDeadLetter {
		t.Fatalf("state = %q, want %q", got.State, domain.DeliveryDeadLetter)
	}
	if got.LastError != ReasonMaxAttempts {
		t.Fatalf("lastError = %q, want %q (overridden, not the original transport reason)", got.LastError, ReasonMaxAttempts)
	}
}

func TestScheduleRetryKeepsRetryingBelowMaxAttempts(t *testing.T) {
	cfg := baseConfig()
	cfg.DeliveryMaxAttempts = 3
	svc, st, _, clk := newFixture(t, cfg)
	msg := newQuestionMessage("hello")
	stored, _, err := st.Messages().InsertMessageIdempotent(context.Background(), msg)
	if err != nil {
		t.Fatalf("seed message: %v", err)
	}
	d := seedDelivery(t, st, domain.Delivery{
		ID: DeliveryIDForMessage(stored.ID), MessageID: stored.ID, TargetPeerID: peerID,
		State: domain.DeliveryInFlight, AttemptCount: 0,
	})

	svc.scheduleRetryOrDeadLetter(context.Background(), d, ReasonTransportError)

	got, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if got.State != domain.DeliveryPending {
		t.Fatalf("state = %q, want %q", got.State, domain.DeliveryPending)
	}
	if got.AttemptCount != 1 {
		t.Fatalf("attemptCount = %d, want 1", got.AttemptCount)
	}
	if got.LastError != ReasonTransportError {
		t.Fatalf("lastError = %q, want %q", got.LastError, ReasonTransportError)
	}
	wantNext := clk.Now().Add(svc.backoff(1))
	if got.NextAttemptAt == nil || !got.NextAttemptAt.Equal(wantNext) {
		t.Fatalf("nextAttemptAt = %v, want %v", got.NextAttemptAt, wantNext)
	}
}

func TestDeadLetterSetsStateAndReason(t *testing.T) {
	svc, st, _, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	stored, _, err := st.Messages().InsertMessageIdempotent(context.Background(), msg)
	if err != nil {
		t.Fatalf("seed message: %v", err)
	}
	d := seedDelivery(t, st, domain.Delivery{
		ID: DeliveryIDForMessage(stored.ID), MessageID: stored.ID, TargetPeerID: peerID,
		State: domain.DeliveryPending,
	})

	svc.deadLetter(context.Background(), d, "custom_reason")

	got, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if got.State != domain.DeliveryDeadLetter || got.LastError != "custom_reason" {
		t.Fatalf("got = %+v, want dead_letter/custom_reason", got)
	}
}

// --- dispatchOne branches (direct, unit-level) ---

func TestDispatchOneSkipsQuarantinedRow(t *testing.T) {
	svc, _, tr, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	d.Quarantined = true

	svc.dispatchOne(context.Background(), d)

	if tr.callCount() != 0 {
		t.Fatalf("transport calls = %d, want 0 for a quarantined row", tr.callCount())
	}
}

func TestDispatchOneSkipsBlockedRow(t *testing.T) {
	svc, _, tr, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	svc.block(d.ID) // defends against a race between quarantine and an already-claimed row

	svc.dispatchOne(context.Background(), d)

	if tr.callCount() != 0 {
		t.Fatalf("transport calls = %d, want 0 for a blocked row", tr.callCount())
	}
}

func TestDispatchOneMessageNotFoundDeadLetters(t *testing.T) {
	svc, st, tr, _ := newFixture(t, baseConfig())
	d := seedDelivery(t, st, domain.Delivery{
		ID: DeliveryIDForMessage("msg_missing"), MessageID: "msg_missing",
		TargetPeerID: peerID, State: domain.DeliveryInFlight,
	})

	svc.dispatchOne(context.Background(), d)

	if tr.callCount() != 0 {
		t.Fatalf("transport calls = %d, want 0 when the message is missing", tr.callCount())
	}
	got, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if got.State != domain.DeliveryDeadLetter || got.LastError != ReasonMessageNotFound {
		t.Fatalf("got = %+v, want dead_letter/%s", got, ReasonMessageNotFound)
	}
}

func TestDispatchOneInvalidEnvelopeDeadLetters(t *testing.T) {
	svc, st, tr, _ := newFixture(t, baseConfig())
	msg := newQuestionMessage("hello")
	msg.Kind = "NOT_A_REAL_KIND"
	stored, _, err := st.Messages().InsertMessageIdempotent(context.Background(), msg)
	if err != nil {
		t.Fatalf("seed message: %v", err)
	}
	d := seedDelivery(t, st, domain.Delivery{
		ID: DeliveryIDForMessage(stored.ID), MessageID: stored.ID,
		TargetPeerID: peerID, State: domain.DeliveryInFlight,
	})

	svc.dispatchOne(context.Background(), d)

	if tr.callCount() != 0 {
		t.Fatalf("transport calls = %d, want 0 for an invalid envelope", tr.callCount())
	}
	got, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if got.State != domain.DeliveryDeadLetter || got.LastError != ReasonInvalidEnvelope {
		t.Fatalf("got = %+v, want dead_letter/%s", got, ReasonInvalidEnvelope)
	}
}

func TestDispatchOnePayloadTooLargeDeadLetters(t *testing.T) {
	cfg := baseConfig()
	cfg.MaxMessageBytes = 10 // smaller than the seeded payload below
	svc, st, tr, _ := newFixture(t, cfg)
	msg := newQuestionMessage(strings.Repeat("x", 100))
	stored, _, err := st.Messages().InsertMessageIdempotent(context.Background(), msg)
	if err != nil {
		t.Fatalf("seed message: %v", err)
	}
	d := seedDelivery(t, st, domain.Delivery{
		ID: DeliveryIDForMessage(stored.ID), MessageID: stored.ID,
		TargetPeerID: peerID, State: domain.DeliveryInFlight,
	})

	svc.dispatchOne(context.Background(), d)

	if tr.callCount() != 0 {
		t.Fatalf("transport calls = %d, want 0 for an oversized payload", tr.callCount())
	}
	got, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if got.State != domain.DeliveryDeadLetter || got.LastError != ReasonPayloadTooLarge {
		t.Fatalf("got = %+v, want dead_letter/%s", got, ReasonPayloadTooLarge)
	}
}

// --- ReclaimStuck ---

func TestReclaimStuckReschedulesExpiredAckWait(t *testing.T) {
	cfg := baseConfig()
	cfg.DeliveryAckTimeout = 5 * time.Second
	cfg.DeliveryMaxAttempts = 10
	svc, st, _, clk := newFixture(t, cfg)
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := svc.RunOnce(context.Background()); err != nil {
		t.Fatalf("RunOnce: %v", err)
	}

	clk.Advance(6 * time.Second) // past the 5s ack deadline, no ack arrived

	n, err := svc.ReclaimStuck(context.Background())
	if err != nil {
		t.Fatalf("ReclaimStuck: %v", err)
	}
	if n != 1 {
		t.Fatalf("ReclaimStuck reclaimed = %d, want 1", n)
	}
	got, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if got.State != domain.DeliveryPending {
		t.Fatalf("state = %q, want pending (claimable again)", got.State)
	}
	if got.AttemptCount != 1 {
		t.Fatalf("attemptCount = %d, want 1", got.AttemptCount)
	}
	if svc.ExecState(d.ID) != ExecReceived {
		t.Fatalf("ExecState = %q, want %q after reclaim", svc.ExecState(d.ID), ExecReceived)
	}
}

func TestReclaimStuckDeadLettersAtMaxAttempts(t *testing.T) {
	cfg := baseConfig()
	cfg.DeliveryAckTimeout = 5 * time.Second
	cfg.DeliveryMaxAttempts = 1 // the ack-timeout's own increment already exhausts it
	svc, st, _, clk := newFixture(t, cfg)
	msg := newQuestionMessage("hello")
	d, err := svc.Enqueue(context.Background(), msg, peerID)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := svc.RunOnce(context.Background()); err != nil {
		t.Fatalf("RunOnce: %v", err)
	}

	clk.Advance(6 * time.Second)

	if _, err := svc.ReclaimStuck(context.Background()); err != nil {
		t.Fatalf("ReclaimStuck: %v", err)
	}
	got, err := st.Deliveries().GetDelivery(context.Background(), d.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if got.State != domain.DeliveryDeadLetter {
		t.Fatalf("state = %q, want %q", got.State, domain.DeliveryDeadLetter)
	}
	if got.LastError != ReasonMaxAttempts {
		t.Fatalf("lastError = %q, want %q", got.LastError, ReasonMaxAttempts)
	}
}

// --- Run: context cancellation / shutdown ---

func TestRunReturnsPromptlyOnContextCancellation(t *testing.T) {
	svc, _, _, _ := newFixture(t, baseConfig())
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // cancelled before Run ever ticks

	done := make(chan error, 1)
	go func() { done <- svc.Run(ctx) }()

	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Run returned %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return after context cancellation; possible goroutine leak")
	}
}

func TestRunDispatchesUntilCancelledThenExitsCleanly(t *testing.T) {
	st := inmem.New()
	clk := domain.NewManualClock(time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC))
	tr := newFakeTransport()
	svc, err := New(Options{
		Store: st, Transport: tr, Clock: clk, Config: baseConfig(),
		Logger: discardLogger(), Jitter: NoJitter, PollInterval: 5 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	msg := newQuestionMessage("hello")
	if _, err := svc.Enqueue(context.Background(), msg, peerID); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- svc.Run(ctx) }()

	select {
	case <-tr.firstCall:
	case <-time.After(2 * time.Second):
		cancel()
		t.Fatal("Run never dispatched the pending delivery")
	}

	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Run returned %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not exit after cancellation; possible goroutine leak")
	}
}

// --- concurrency safety ---

// TestConcurrentRunOnceDoesNotDoubleDeliver drives several goroutines calling
// RunOnce concurrently against one shared store (simulating concurrent
// workers/replicas). dispatchOne itself has no internal concurrency; the
// guarantee under test is that the store's atomic ClaimDue state flip
// (pending -> in_flight) prevents any delivery from being claimed, and
// therefore dispatched, more than once.
func TestConcurrentRunOnceDoesNotDoubleDeliver(t *testing.T) {
	svc, _, tr, _ := newFixture(t, baseConfig())
	svc.batch = 3 // force several claim cycles across many deliveries

	const n = 20
	for i := 0; i < n; i++ {
		msg := newQuestionMessage(fmt.Sprintf("hello-%d", i))
		if _, err := svc.Enqueue(context.Background(), msg, peerID); err != nil {
			t.Fatalf("Enqueue #%d: %v", i, err)
		}
	}

	var wg sync.WaitGroup
	var totalClaimed int64
	const workers = 4
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				claimed, err := svc.RunOnce(context.Background())
				if err != nil {
					t.Errorf("RunOnce: %v", err)
					return
				}
				atomic.AddInt64(&totalClaimed, int64(claimed))
				if claimed == 0 {
					return
				}
			}
		}()
	}
	wg.Wait()

	if int(totalClaimed) != n {
		t.Fatalf("total claimed across workers = %d, want %d (every row claimed exactly once)", totalClaimed, n)
	}
	if tr.callCount() != n {
		t.Fatalf("transport calls = %d, want %d (no double delivery)", tr.callCount(), n)
	}
	seen := map[string]int{}
	for _, c := range tr.allCalls() {
		seen[c.env.MessageID]++
	}
	for id, count := range seen {
		if count != 1 {
			t.Errorf("message %q delivered %d times, want exactly 1", id, count)
		}
	}
	if len(seen) != n {
		t.Errorf("distinct messages delivered = %d, want %d", len(seen), n)
	}
}

// --- buildEnvelope ---

func TestBuildEnvelopeMirrorsMessageAndDelivery(t *testing.T) {
	now := time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)
	parent := "msg_parent"
	msg := domain.Message{
		ID: "msg_child", ConversationID: "conv_1", TurnID: "turn_1",
		ParentMessageID: &parent, Kind: string(protocol.KindClarificationResponse),
		BodyJSON: json.RawMessage(`{"text":"ok"}`),
	}
	d := domain.Delivery{ID: "del_1", TargetPeerID: peerID}

	env := buildEnvelope(msg, d, now)

	if env.Version != protocol.Version {
		t.Errorf("version = %d, want %d", env.Version, protocol.Version)
	}
	if env.MessageID != msg.ID || env.ConversationID != msg.ConversationID ||
		env.TurnID != msg.TurnID || env.TargetPeerID != peerID ||
		env.Type != protocol.KindClarificationResponse || env.ReplyTo != parent {
		t.Fatalf("buildEnvelope = %+v, want it to mirror msg=%+v d=%+v", env, msg, d)
	}
	if !env.Timestamp.Equal(now) {
		t.Errorf("timestamp = %v, want %v", env.Timestamp, now)
	}
	if string(env.Payload) != string(msg.BodyJSON) {
		t.Errorf("payload = %s, want %s", env.Payload, msg.BodyJSON)
	}
}

func TestBuildEnvelopeOmitsReplyToWithoutParent(t *testing.T) {
	msg := domain.Message{ID: "msg_1", Kind: string(protocol.KindQuestion), ConversationID: "conv_1", TurnID: "turn_1"}
	d := domain.Delivery{TargetPeerID: peerID}

	env := buildEnvelope(msg, d, time.Now())

	if env.ReplyTo != "" {
		t.Errorf("replyTo = %q, want empty when ParentMessageID is nil", env.ReplyTo)
	}
}
