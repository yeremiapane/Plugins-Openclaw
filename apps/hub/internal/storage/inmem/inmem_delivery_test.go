package inmem

import (
	"context"
	"errors"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestEnqueueDuplicateConflict(t *testing.T) {
	st := New()
	ctx := context.Background()
	d := domain.Delivery{ID: "del_1", MessageID: "msg_1", TargetPeerID: "peer_1", State: domain.DeliveryPending}
	if _, err := st.Deliveries().Enqueue(ctx, d); err != nil {
		t.Fatalf("first enqueue: %v", err)
	}
	if _, err := st.Deliveries().Enqueue(ctx, d); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("second enqueue err = %v, want conflict", err)
	}
}

func TestGetDeliveryNotFound(t *testing.T) {
	st := New()
	if _, err := st.Deliveries().GetDelivery(context.Background(), "del_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

// TestClaimDueFiltersAndClaims proves ClaimDue only claims pending,
// non-quarantined, due (next_attempt_at <= now or nil) rows, transitions them
// to in_flight, and respects the limit.
func TestClaimDueFiltersAndClaims(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	past := now.Add(-time.Minute)
	future := now.Add(time.Minute)

	seed := map[string]domain.Delivery{
		"del_due_nil":     {ID: "del_due_nil", State: domain.DeliveryPending},
		"del_due_past":    {ID: "del_due_past", State: domain.DeliveryPending, NextAttemptAt: &past},
		"del_not_due":     {ID: "del_not_due", State: domain.DeliveryPending, NextAttemptAt: &future},
		"del_in_flight":   {ID: "del_in_flight", State: domain.DeliveryInFlight},
		"del_quarantined": {ID: "del_quarantined", State: domain.DeliveryPending, Quarantined: true},
	}
	for id, d := range seed {
		if _, err := st.Deliveries().Enqueue(ctx, d); err != nil {
			t.Fatalf("seed %s: %v", id, err)
		}
	}

	claimed, err := st.Deliveries().ClaimDue(ctx, now, 0)
	if err != nil {
		t.Fatalf("claim: %v", err)
	}
	gotIDs := make([]string, len(claimed))
	for i, d := range claimed {
		gotIDs[i] = d.ID
	}
	sort.Strings(gotIDs)
	if len(gotIDs) != 2 || gotIDs[0] != "del_due_nil" || gotIDs[1] != "del_due_past" {
		t.Fatalf("claimed = %v, want [del_due_nil del_due_past]", gotIDs)
	}

	for _, id := range gotIDs {
		got, err := st.Deliveries().GetDelivery(ctx, id)
		if err != nil || got.State != domain.DeliveryInFlight {
			t.Fatalf("%s state = %v err=%v, want in_flight", id, got.State, err)
		}
	}
	// Non-matching rows are untouched.
	if got, _ := st.Deliveries().GetDelivery(ctx, "del_not_due"); got.State != domain.DeliveryPending {
		t.Fatalf("del_not_due state = %s, want still pending", got.State)
	}
	if got, _ := st.Deliveries().GetDelivery(ctx, "del_quarantined"); got.State != domain.DeliveryPending {
		t.Fatalf("del_quarantined state = %s, want still pending (never auto-dispatched)", got.State)
	}

	// Already-claimed rows are no longer due on a second call.
	again, err := st.Deliveries().ClaimDue(ctx, now, 0)
	if err != nil {
		t.Fatalf("second claim: %v", err)
	}
	if len(again) != 0 {
		t.Fatalf("second claim = %+v, want empty", again)
	}
}

func TestClaimDueRespectsLimit(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	for i := 0; i < 5; i++ {
		id := domain.NewID(domain.PrefixDelivery)
		if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: id, State: domain.DeliveryPending}); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	claimed, err := st.Deliveries().ClaimDue(ctx, now, 2)
	if err != nil {
		t.Fatalf("claim: %v", err)
	}
	if len(claimed) != 2 {
		t.Fatalf("len(claimed) = %d, want 2", len(claimed))
	}
}

func TestStampAckDeadline(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	if err := st.Deliveries().StampAckDeadline(ctx, "del_missing", now); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}
	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: "del_1", State: domain.DeliveryPending}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Deliveries().StampAckDeadline(ctx, "del_1", now); err != nil {
		t.Fatalf("stamp: %v", err)
	}
	got, _ := st.Deliveries().GetDelivery(ctx, "del_1")
	if got.AckDeadlineAt == nil || !got.AckDeadlineAt.Equal(now) {
		t.Fatalf("AckDeadlineAt = %v, want %v", got.AckDeadlineAt, now)
	}
}

func TestMarkSent(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	if err := st.Deliveries().MarkSent(ctx, "del_missing", now); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}
	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: "del_1", State: domain.DeliveryInFlight}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Deliveries().MarkSent(ctx, "del_1", now); err != nil {
		t.Fatalf("mark sent: %v", err)
	}
	got, _ := st.Deliveries().GetDelivery(ctx, "del_1")
	if got.ExecState != deliveryExecRunning {
		t.Fatalf("ExecState = %s, want %s", got.ExecState, deliveryExecRunning)
	}
	if got.AckDeadlineAt == nil || !got.AckDeadlineAt.Equal(now) {
		t.Fatalf("AckDeadlineAt = %v, want %v", got.AckDeadlineAt, now)
	}
}

// TestReclaimStuckInFlight proves the ack-timeout reclaim path: an in_flight,
// non-quarantined row whose ack deadline has passed is returned to pending
// with an incremented attempt count, a due next_attempt_at, a cleared ack
// deadline and the ack_timeout reason; rows not past their deadline, already
// pending, or quarantined are left alone.
func TestReclaimStuckInFlight(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	past := now.Add(-time.Minute)
	future := now.Add(time.Minute)

	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: "del_stuck", State: domain.DeliveryInFlight, AckDeadlineAt: &past, AttemptCount: 1}); err != nil {
		t.Fatalf("seed stuck: %v", err)
	}
	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: "del_not_due", State: domain.DeliveryInFlight, AckDeadlineAt: &future}); err != nil {
		t.Fatalf("seed not due: %v", err)
	}
	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: "del_no_deadline", State: domain.DeliveryInFlight}); err != nil {
		t.Fatalf("seed no deadline: %v", err)
	}
	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: "del_quarantined", State: domain.DeliveryInFlight, AckDeadlineAt: &past, Quarantined: true}); err != nil {
		t.Fatalf("seed quarantined: %v", err)
	}

	reclaimed, err := st.Deliveries().ReclaimStuckInFlight(ctx, now, 0)
	if err != nil {
		t.Fatalf("reclaim: %v", err)
	}
	if len(reclaimed) != 1 || reclaimed[0].ID != "del_stuck" {
		t.Fatalf("reclaimed = %+v, want [del_stuck]", reclaimed)
	}

	got, _ := st.Deliveries().GetDelivery(ctx, "del_stuck")
	if got.State != domain.DeliveryPending {
		t.Fatalf("state = %s, want pending", got.State)
	}
	if got.AttemptCount != 2 {
		t.Fatalf("AttemptCount = %d, want 2", got.AttemptCount)
	}
	if got.AckDeadlineAt != nil {
		t.Fatalf("AckDeadlineAt = %v, want nil", got.AckDeadlineAt)
	}
	if got.NextAttemptAt == nil || !got.NextAttemptAt.Equal(now) {
		t.Fatalf("NextAttemptAt = %v, want %v", got.NextAttemptAt, now)
	}
	if got.LastError != reasonAckTimeout {
		t.Fatalf("LastError = %q, want %q", got.LastError, reasonAckTimeout)
	}
}

func TestQuarantine(t *testing.T) {
	st := New()
	ctx := context.Background()
	if err := st.Deliveries().Quarantine(ctx, "del_missing", "reason"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}
	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: "del_1", State: domain.DeliveryInFlight}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Deliveries().Quarantine(ctx, "del_1", "exec outcome unknown"); err != nil {
		t.Fatalf("quarantine: %v", err)
	}
	got, _ := st.Deliveries().GetDelivery(ctx, "del_1")
	if !got.Quarantined {
		t.Fatalf("Quarantined = false, want true")
	}
	if got.ExecState != deliveryExecUnknown {
		t.Fatalf("ExecState = %s, want %s", got.ExecState, deliveryExecUnknown)
	}
	if got.LastError != "exec outcome unknown" {
		t.Fatalf("LastError = %q, want %q", got.LastError, "exec outcome unknown")
	}
}

func TestAck(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	if err := st.Deliveries().Ack(ctx, "del_missing", now); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}
	past := now.Add(-time.Minute)
	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: "del_1", State: domain.DeliveryInFlight, AckDeadlineAt: &past}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Deliveries().Ack(ctx, "del_1", now); err != nil {
		t.Fatalf("ack: %v", err)
	}
	got, _ := st.Deliveries().GetDelivery(ctx, "del_1")
	if got.State != domain.DeliveryAcked {
		t.Fatalf("state = %s, want acked", got.State)
	}
	if got.AckedAt == nil || !got.AckedAt.Equal(now) {
		t.Fatalf("AckedAt = %v, want %v", got.AckedAt, now)
	}
	if got.ExecState != deliveryExecCompleted {
		t.Fatalf("ExecState = %s, want %s", got.ExecState, deliveryExecCompleted)
	}
	if got.AckDeadlineAt != nil {
		t.Fatalf("AckDeadlineAt = %v, want nil (cleared on ack)", got.AckDeadlineAt)
	}
}

func TestRetry(t *testing.T) {
	st := New()
	ctx := context.Background()
	next := time.Now().Add(time.Minute)
	if err := st.Deliveries().Retry(ctx, "del_missing", next, "transient error"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}
	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: "del_1", State: domain.DeliveryInFlight, AttemptCount: 1}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Deliveries().Retry(ctx, "del_1", next, "transient error"); err != nil {
		t.Fatalf("retry: %v", err)
	}
	got, _ := st.Deliveries().GetDelivery(ctx, "del_1")
	if got.State != domain.DeliveryPending {
		t.Fatalf("state = %s, want pending", got.State)
	}
	if got.AttemptCount != 2 {
		t.Fatalf("AttemptCount = %d, want 2", got.AttemptCount)
	}
	if got.NextAttemptAt == nil || !got.NextAttemptAt.Equal(next) {
		t.Fatalf("NextAttemptAt = %v, want %v", got.NextAttemptAt, next)
	}
	if got.LastError != "transient error" {
		t.Fatalf("LastError = %q, want %q", got.LastError, "transient error")
	}
}

func TestDeadLetter(t *testing.T) {
	st := New()
	ctx := context.Background()
	if err := st.Deliveries().DeadLetter(ctx, "del_missing", "attempts exhausted"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}
	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: "del_1", State: domain.DeliveryPending}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Deliveries().DeadLetter(ctx, "del_1", "attempts exhausted"); err != nil {
		t.Fatalf("dead letter: %v", err)
	}
	got, _ := st.Deliveries().GetDelivery(ctx, "del_1")
	if got.State != domain.DeliveryDeadLetter {
		t.Fatalf("state = %s, want dead_letter", got.State)
	}
	if got.LastError != "attempts exhausted" {
		t.Fatalf("LastError = %q, want %q", got.LastError, "attempts exhausted")
	}
}

// TestClaimDueConcurrentNoDoubleClaim is the outbox's central safety
// property: "concurrent workers do not double-dispatch". Many goroutines
// call ClaimDue concurrently against the same pool of pending deliveries;
// across all callers, every delivery must be claimed exactly once in total.
// Run with -race.
func TestClaimDueConcurrentNoDoubleClaim(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	const total = 100
	ids := make([]string, total)
	for i := 0; i < total; i++ {
		id := domain.NewID(domain.PrefixDelivery)
		ids[i] = id
		if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{ID: id, State: domain.DeliveryPending}); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}

	const workers = 10
	var wg sync.WaitGroup
	var mu sync.Mutex
	claimedBy := map[string]int{}
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				batch, err := st.Deliveries().ClaimDue(ctx, now, 3)
				if err != nil {
					t.Errorf("claim: %v", err)
					return
				}
				if len(batch) == 0 {
					return
				}
				mu.Lock()
				for _, d := range batch {
					claimedBy[d.ID]++
				}
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	if len(claimedBy) != total {
		t.Fatalf("claimed %d distinct deliveries, want %d", len(claimedBy), total)
	}
	for id, n := range claimedBy {
		if n != 1 {
			t.Fatalf("delivery %s claimed %d times, want exactly 1 (double dispatch)", id, n)
		}
	}
}
