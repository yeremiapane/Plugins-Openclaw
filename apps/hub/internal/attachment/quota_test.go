package attachment

import (
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// day0/day1 straddle a UTC day boundary for rollover assertions below.
var (
	day0Late  = time.Date(2026, 1, 1, 23, 59, 59, 0, time.UTC)
	day1Early = time.Date(2026, 1, 2, 0, 0, 1, 0, time.UTC)
)

// TestAttachmentQuotaUnderAndAtCap proves Acquire allows every reservation
// strictly under the cap and denies once the cap is reached (>=, not just >).
func TestAttachmentQuotaUnderAndAtCap(t *testing.T) {
	q := NewAttachmentQuota(2)
	now := time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC)

	if err := q.Acquire("peerB", now); err != nil {
		t.Fatalf("1st acquire: %v", err)
	}
	if err := q.Acquire("peerB", now); err != nil {
		t.Fatalf("2nd acquire (at cap, still allowed): %v", err)
	}
	err := q.Acquire("peerB", now)
	var qe *QuotaError
	if !errors.As(err, &qe) || qe.Reason != ReasonDailyCap {
		t.Fatalf("3rd acquire err = %v, want QuotaError{ReasonDailyCap}", err)
	}
	if !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("errors.Is(err, ErrQuotaExceeded) = false for %v", err)
	}
}

// TestAttachmentQuotaDisabled proves a <=0 dailyCap disables the cap
// entirely: Acquire always succeeds regardless of how many times it is
// called.
func TestAttachmentQuotaDisabled(t *testing.T) {
	for _, cap := range []int{0, -1} {
		q := NewAttachmentQuota(cap)
		now := time.Now()
		for i := 0; i < 10; i++ {
			if err := q.Acquire("peerB", now); err != nil {
				t.Fatalf("cap=%d acquire #%d unexpectedly denied: %v", cap, i, err)
			}
		}
	}
}

// TestAttachmentQuotaDayRollover proves the per-UTC-day counter resets when
// dayKey(now) changes, using clock values that straddle midnight precisely
// (23:59:59 vs 00:00:01).
func TestAttachmentQuotaDayRollover(t *testing.T) {
	q := NewAttachmentQuota(1)
	clk := domain.NewManualClock(day0Late)

	if err := q.Acquire("peerB", clk.Now()); err != nil {
		t.Fatalf("day0 acquire: %v", err)
	}
	if err := q.Acquire("peerB", clk.Now()); err == nil {
		t.Fatal("day0 2nd acquire unexpectedly succeeded, want daily cap denial")
	}

	clk.Set(day1Early)
	if err := q.Acquire("peerB", clk.Now()); err != nil {
		t.Fatalf("day1 acquire after rollover: %v", err)
	}
}

// TestAttachmentQuotaReleaseUndoesReservation proves Release gives back a
// slot reserved earlier the same day, letting a subsequent Acquire succeed
// again at the cap.
func TestAttachmentQuotaReleaseUndoesReservation(t *testing.T) {
	q := NewAttachmentQuota(1)
	now := time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC)

	if err := q.Acquire("peerB", now); err != nil {
		t.Fatalf("1st acquire: %v", err)
	}
	if err := q.Acquire("peerB", now); err == nil {
		t.Fatal("2nd acquire unexpectedly succeeded before release")
	}
	q.Release("peerB", now)
	if err := q.Acquire("peerB", now); err != nil {
		t.Fatalf("acquire after release: %v", err)
	}
}

// TestAttachmentQuotaReleaseNoOpCases covers the documented safe no-ops: an
// unknown peer, and a release that lands after a UTC day rollover (the
// counter has already reset, so there is nothing to give back).
func TestAttachmentQuotaReleaseNoOpCases(t *testing.T) {
	q := NewAttachmentQuota(1)

	q.Release("peer_never_seen", time.Now()) // no-op, must not panic

	clk := domain.NewManualClock(day0Late)
	if err := q.Acquire("peerB", clk.Now()); err != nil {
		t.Fatalf("day0 acquire: %v", err)
	}
	// Release arrives after the day already rolled over: must be a no-op,
	// i.e. must NOT give back a slot in the (already-reset) new day's count.
	clk.Set(day1Early)
	q.Release("peerB", clk.Now())
	if err := q.Acquire("peerB", clk.Now()); err != nil {
		t.Fatalf("day1 1st acquire: %v", err)
	}
	err := q.Acquire("peerB", clk.Now())
	var qe *QuotaError
	if !errors.As(err, &qe) || qe.Reason != ReasonDailyCap {
		t.Fatalf("day1 2nd acquire err = %v, want ReasonDailyCap (stale release must not have freed a slot)", err)
	}
}

// TestAttachmentQuotaReleaseNeverGoesNegative proves a double-release for the
// same day stays clamped at 0, so it never lets a peer bank "negative usage"
// that would defeat the cap on a subsequent day with carry-over logic.
func TestAttachmentQuotaReleaseNeverGoesNegative(t *testing.T) {
	q := NewAttachmentQuota(1)
	now := time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC)

	if err := q.Acquire("peerB", now); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	q.Release("peerB", now)
	q.Release("peerB", now) // already at 0: must stay a no-op

	if err := q.Acquire("peerB", now); err != nil {
		t.Fatalf("1st acquire after double release: %v", err)
	}
	if err := q.Acquire("peerB", now); err == nil {
		t.Fatal("2nd acquire unexpectedly succeeded, want cap=1 denial (double release must not have banked an extra slot)")
	}
}

// TestAttachmentQuotaPerPeerIsolation proves one peer exhausting its cap
// never affects another peer's quota.
func TestAttachmentQuotaPerPeerIsolation(t *testing.T) {
	q := NewAttachmentQuota(1)
	now := time.Now()

	if err := q.Acquire("peerB", now); err != nil {
		t.Fatalf("peerB acquire: %v", err)
	}
	if err := q.Acquire("peerB", now); err == nil {
		t.Fatal("peerB 2nd acquire unexpectedly succeeded")
	}
	if err := q.Acquire("peerC", now); err != nil {
		t.Fatalf("peerC acquire should be unaffected by peerB's cap: %v", err)
	}
}

// TestAttachmentQuotaConcurrentAcquireNoOverAdmit drives Acquire from many
// goroutines against a small daily cap and asserts the quota never admits
// more than the configured cap, proving the mutex genuinely serialises the
// check-then-reserve sequence (run with -race).
func TestAttachmentQuotaConcurrentAcquireNoOverAdmit(t *testing.T) {
	const dailyCap = 50
	const attempts = 500
	q := NewAttachmentQuota(dailyCap)
	now := time.Now()

	var wg sync.WaitGroup
	var mu sync.Mutex
	admitted := 0
	for i := 0; i < attempts; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := q.Acquire("peerB", now); err == nil {
				mu.Lock()
				admitted++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	if admitted != dailyCap {
		t.Fatalf("admitted = %d, want exactly %d (daily cap must not be over-admitted under concurrency)", admitted, dailyCap)
	}
}

// TestAttachmentDayKeyFormat pins dayKey's exact format and UTC
// normalisation, since every rollover decision depends on it.
func TestAttachmentDayKeyFormat(t *testing.T) {
	inUTC := time.Date(2026, 3, 4, 0, 0, 0, 0, time.UTC)
	if got := dayKey(inUTC); got != "2026-03-04" {
		t.Fatalf("dayKey(UTC) = %q, want %q", got, "2026-03-04")
	}
	tokyo := time.FixedZone("UTC+9", 9*60*60)
	justAfterUTCMidnight := time.Date(2026, 3, 4, 8, 30, 0, 0, tokyo) // 2026-03-03 23:30 UTC
	if got := dayKey(justAfterUTCMidnight); got != "2026-03-03" {
		t.Fatalf("dayKey(tokyo) = %q, want %q (must normalise to UTC day)", got, "2026-03-03")
	}
}
