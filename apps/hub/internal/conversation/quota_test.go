package conversation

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

// TestQuotaLimiterDailyCapUnderAndAtCap covers the daily-cap dimension in
// isolation: qps/burst/maxConcurrent are generous so only the daily cap can
// deny, and the cap is evaluated as >= (an exact-cap request is denied, not
// just over-cap).
func TestQuotaLimiterDailyCapUnderAndAtCap(t *testing.T) {
	lim := NewQuotaLimiter(1000, 1000, 0, 2)
	now := time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC)

	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("1st acquire: %v", err)
	}
	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("2nd acquire (at cap, still allowed): %v", err)
	}
	err := lim.Acquire("peerB", now)
	if err == nil {
		t.Fatal("3rd acquire unexpectedly succeeded, want daily cap denial")
	}
	var qe *QuotaError
	if !errors.As(err, &qe) || qe.Reason != ReasonDailyCap {
		t.Fatalf("err = %v, want QuotaError{ReasonDailyCap}", err)
	}
	if !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("errors.Is(err, ErrQuotaExceeded) = false for %v", err)
	}
}

// TestQuotaLimiterDailyCapRollsOverAtUTCMidnight proves the per-UTC-day
// counter resets when dayKey(now) changes, using clock values that straddle
// midnight precisely (23:59:59 vs 00:00:01).
func TestQuotaLimiterDailyCapRollsOverAtUTCMidnight(t *testing.T) {
	lim := NewQuotaLimiter(1000, 1000, 0, 1)
	clk := domain.NewManualClock(day0Late)

	if err := lim.Acquire("peerB", clk.Now()); err != nil {
		t.Fatalf("day0 acquire: %v", err)
	}
	if err := lim.Acquire("peerB", clk.Now()); err == nil {
		t.Fatal("day0 2nd acquire unexpectedly succeeded, want daily cap denial")
	}

	clk.Set(day1Early)
	if err := lim.Acquire("peerB", clk.Now()); err != nil {
		t.Fatalf("day1 acquire after rollover: %v", err)
	}
}

// TestQuotaLimiterMaxConcurrentCap covers the in-flight turn cap: Acquire
// blocks once inflight reaches the cap, and Release frees a slot.
func TestQuotaLimiterMaxConcurrentCap(t *testing.T) {
	lim := NewQuotaLimiter(1000, 1000, 1, 0)
	now := time.Now()

	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("1st acquire: %v", err)
	}
	err := lim.Acquire("peerB", now)
	var qe *QuotaError
	if !errors.As(err, &qe) || qe.Reason != ReasonMaxConcurrent {
		t.Fatalf("err = %v, want QuotaError{ReasonMaxConcurrent}", err)
	}

	lim.Release("peerB", now)
	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("acquire after release: %v", err)
	}
}

// TestQuotaLimiterRateLimiting covers the token-bucket dimension: a peer
// burns its burst, is denied with no refill, then is allowed again once
// enough wall-clock time has passed for the configured qps to refill at
// least one token.
func TestQuotaLimiterRateLimiting(t *testing.T) {
	lim := NewQuotaLimiter(1 /* qps */, 1 /* burst */, 0, 0)
	now := time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC)

	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("1st acquire: %v", err)
	}
	err := lim.Acquire("peerB", now) // same instant: no refill
	var qe *QuotaError
	if !errors.As(err, &qe) || qe.Reason != ReasonRateLimited {
		t.Fatalf("err = %v, want QuotaError{ReasonRateLimited}", err)
	}

	later := now.Add(1100 * time.Millisecond) // > 1s at 1 qps refills >=1 token
	if err := lim.Acquire("peerB", later); err != nil {
		t.Fatalf("acquire after refill: %v", err)
	}
}

// TestQuotaLimiterTokensClampToBurst proves refill never exceeds the bucket
// capacity even after a very long idle period.
func TestQuotaLimiterTokensClampToBurst(t *testing.T) {
	lim := NewQuotaLimiter(1000, 2 /* burst */, 0, 0)
	now := time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC)

	// Prime the bucket, then idle for a long time so tokens would massively
	// overflow burst without clamping.
	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("prime: %v", err)
	}
	later := now.Add(24 * time.Hour)
	// Exactly burst (2) acquisitions must succeed; a 3rd must still be denied
	// by maxConcurrent/dailyCap-free rate limiting only if tokens truly
	// clamped at burst=2 rather than growing unbounded.
	if err := lim.Acquire("peerB", later); err != nil {
		t.Fatalf("1st acquire after long idle: %v", err)
	}
	if err := lim.Acquire("peerB", later); err != nil {
		t.Fatalf("2nd acquire after long idle: %v", err)
	}
	err := lim.Acquire("peerB", later)
	var qe *QuotaError
	if !errors.As(err, &qe) || qe.Reason != ReasonRateLimited {
		t.Fatalf("3rd acquire err = %v, want ReasonRateLimited (tokens must clamp to burst)", err)
	}
}

// TestQuotaLimiterDenialReservesNothing proves every cap is evaluated BEFORE
// reserving: a denial on one dimension (maxConcurrent) must not consume a
// daily-cap slot, so a later successful acquire still counts correctly
// against the daily cap.
func TestQuotaLimiterDenialReservesNothing(t *testing.T) {
	lim := NewQuotaLimiter(1000, 1000, 1 /* maxConcurrent */, 2 /* dailyCap */)
	now := time.Now()

	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("1st acquire: %v", err)
	}
	// Denied by maxConcurrent (inflight already 1); must NOT touch dayCount.
	if err := lim.Acquire("peerB", now); !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("2nd acquire err = %v, want quota exceeded (max concurrent)", err)
	}
	lim.Release("peerB", now)
	// dayCount should now become 2 (not 3), i.e. the denied call above never
	// incremented it.
	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("3rd acquire (dayCount should be 2 of 2): %v", err)
	}
	lim.Release("peerB", now)
	err := lim.Acquire("peerB", now)
	var qe *QuotaError
	if !errors.As(err, &qe) || qe.Reason != ReasonDailyCap {
		t.Fatalf("4th acquire err = %v, want ReasonDailyCap (confirms dayCount==2, not 3)", err)
	}
}

// TestQuotaLimiterReasonPriority proves the three caps are checked in a
// stable order (maxConcurrent, then dailyCap, then rate) when more than one
// would independently deny.
func TestQuotaLimiterReasonPriority(t *testing.T) {
	lim := NewQuotaLimiter(1000, 1000, 1 /* maxConcurrent */, 1 /* dailyCap */)
	now := time.Now()

	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("1st acquire: %v", err)
	}
	// inflight=1 (>=maxConcurrent) AND dayCount=1 (>=dailyCap) both hold now;
	// maxConcurrent must win.
	err := lim.Acquire("peerB", now)
	var qe *QuotaError
	if !errors.As(err, &qe) || qe.Reason != ReasonMaxConcurrent {
		t.Fatalf("err = %v, want ReasonMaxConcurrent (checked before dailyCap)", err)
	}
}

// TestQuotaLimiterReleaseIsSafe covers Release edge cases: releasing an
// unknown peer, and releasing an already-empty peer, are no-ops (never go
// negative / never panic).
func TestQuotaLimiterReleaseIsSafe(t *testing.T) {
	lim := NewQuotaLimiter(1000, 1000, 1, 0)
	now := time.Now()

	lim.Release("peer_never_seen", now) // no-op, must not panic

	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	lim.Release("peerB", now)
	lim.Release("peerB", now) // second release: already at 0, must stay a no-op

	// inflight must be exactly 0 again (not negative, which would silently
	// defeat maxConcurrent by requiring 2 releases to free 1 slot next time).
	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("acquire after double release: %v", err)
	}
	if err := lim.Acquire("peerB", now); err == nil {
		t.Fatal("2nd concurrent acquire unexpectedly succeeded, want maxConcurrent denial")
	}
}

// TestQuotaLimiterPerPeerIsolation proves one peer exhausting its cap never
// affects another peer's quota.
func TestQuotaLimiterPerPeerIsolation(t *testing.T) {
	lim := NewQuotaLimiter(1000, 1000, 0, 1)
	now := time.Now()

	if err := lim.Acquire("peerB", now); err != nil {
		t.Fatalf("peerB acquire: %v", err)
	}
	if err := lim.Acquire("peerB", now); err == nil {
		t.Fatal("peerB 2nd acquire unexpectedly succeeded")
	}
	if err := lim.Acquire("peerC", now); err != nil {
		t.Fatalf("peerC acquire should be unaffected by peerB's cap: %v", err)
	}
}

// TestQuotaLimiterConcurrentAcquireNoOverAdmit drives Acquire from many
// goroutines against a small daily cap and asserts the limiter never admits
// more than the configured cap, proving the mutex genuinely serialises the
// check-then-reserve sequence (run with -race).
func TestQuotaLimiterConcurrentAcquireNoOverAdmit(t *testing.T) {
	const cap = 50
	const attempts = 500
	lim := NewQuotaLimiter(1_000_000 /* qps */, 1_000_000 /* burst */, 0, cap)
	now := time.Now()

	var wg sync.WaitGroup
	var mu sync.Mutex
	admitted := 0
	for i := 0; i < attempts; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := lim.Acquire("peerB", now); err == nil {
				mu.Lock()
				admitted++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	if admitted != cap {
		t.Fatalf("admitted = %d, want exactly %d (daily cap must not be over-admitted under concurrency)", admitted, cap)
	}
}

// TestDayKeyFormat pins dayKey's exact format and UTC normalisation, since
// every rollover decision depends on it.
func TestDayKeyFormat(t *testing.T) {
	inUTC := time.Date(2026, 3, 4, 0, 0, 0, 0, time.UTC)
	if got := dayKey(inUTC); got != "2026-03-04" {
		t.Fatalf("dayKey(UTC) = %q, want %q", got, "2026-03-04")
	}
	// A non-UTC zone that crosses the UTC day boundary must key off the UTC
	// day, not the local wall-clock day.
	tokyo := time.FixedZone("UTC+9", 9*60*60)
	justAfterUTCMidnight := time.Date(2026, 3, 4, 8, 30, 0, 0, tokyo) // 2026-03-03 23:30 UTC
	if got := dayKey(justAfterUTCMidnight); got != "2026-03-03" {
		t.Fatalf("dayKey(tokyo) = %q, want %q (must normalise to UTC day)", got, "2026-03-03")
	}
}
