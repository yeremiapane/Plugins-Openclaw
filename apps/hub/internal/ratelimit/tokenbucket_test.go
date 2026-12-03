package ratelimit

import (
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestNewStartsFullAndAllowDrainsToEmpty(t *testing.T) {
	b := New(0, 3) // qps=0: no refill, isolates burst-drain behaviour.

	for i := 0; i < 3; i++ {
		if !b.Allow() {
			t.Fatalf("Allow() #%d = false, want true (bucket should start full at burst)", i+1)
		}
	}
	if b.Allow() {
		t.Fatalf("Allow() after draining burst = true, want false")
	}
}

func TestSetLimitsCapsTokensAtTheNewBurst(t *testing.T) {
	b := New(0, 5)
	if !b.Allow() {
		t.Fatal("expected a token")
	}
	b.SetLimits(0, 1)
	if b.tokens != 1 || b.burst != 1 {
		t.Fatalf("tokens %v burst %v", b.tokens, b.burst)
	}
	if !b.Allow() || b.Allow() {
		t.Fatal("burst was not capped at one remaining token")
	}
}

func TestNewNonPositiveBurstAlwaysDenies(t *testing.T) {
	// New's doc: "A non-positive burst yields a bucket that always denies
	// (fail-closed)."
	for _, burst := range []int{0, -1, -100} {
		t.Run(strconv.Itoa(burst), func(t *testing.T) {
			b := New(100, burst)
			if b.Allow() {
				t.Fatalf("Allow() with burst=%d = true, want false (fail-closed)", burst)
			}
			if !b.Full() {
				t.Fatalf("Full() with burst=%d = false, want true (0 tokens == 0 burst)", burst)
			}
		})
	}
}

func TestRefillAccruesOverElapsedTimeCappedAtBurst(t *testing.T) {
	clock := domain.NewManualClock(time.Now())
	b := NewWithClock(2, 5, clock.Now) // 2 tokens/sec, burst 5.

	for i := 0; i < 5; i++ {
		if !b.Allow() {
			t.Fatalf("initial drain Allow() #%d = false, want true", i+1)
		}
	}
	if b.Allow() {
		t.Fatalf("Allow() on empty bucket = true, want false")
	}

	// 1s at 2 tokens/sec should credit exactly 2 tokens: two Allow() succeed,
	// the third must fail.
	clock.Advance(1 * time.Second)
	if !b.Allow() {
		t.Fatalf("Allow() #1 after 1s refill = false, want true")
	}
	if !b.Allow() {
		t.Fatalf("Allow() #2 after 1s refill = false, want true")
	}
	if b.Allow() {
		t.Fatalf("Allow() #3 after 1s refill (only 2 tokens credited) = true, want false")
	}

	// A large elapsed time must cap accrual at burst, not overflow it.
	clock.Advance(1 * time.Hour)
	if !b.Full() {
		t.Fatalf("Full() after long idle period = false, want true (refill caps at burst)")
	}
	for i := 0; i < 5; i++ {
		if !b.Allow() {
			t.Fatalf("post-cap drain Allow() #%d = false, want true", i+1)
		}
	}
	if b.Allow() {
		t.Fatalf("Allow() after draining capped refill = true, want false (no overflow beyond burst)")
	}
}

func TestZeroRateNeverRefills(t *testing.T) {
	clock := domain.NewManualClock(time.Now())
	b := NewWithClock(0, 2, clock.Now)

	if !b.Allow() || !b.Allow() {
		t.Fatalf("expected the initial burst of 2 tokens to be available")
	}
	if b.Allow() {
		t.Fatalf("Allow() on drained zero-rate bucket = true, want false")
	}

	clock.Advance(24 * time.Hour)
	if b.Allow() {
		t.Fatalf("Allow() after advancing time on a zero-rate (qps=0) bucket = true, want false (no refill)")
	}
}

func TestFullReflectsBurstCapacity(t *testing.T) {
	clock := domain.NewManualClock(time.Now())
	b := NewWithClock(1, 2, clock.Now)

	if !b.Full() {
		t.Fatalf("a freshly-constructed bucket must report Full() == true")
	}
	if !b.Allow() {
		t.Fatalf("Allow() on a fresh bucket = false, want true")
	}
	if b.Full() {
		t.Fatalf("Full() immediately after consuming a token = true, want false")
	}

	clock.Advance(1 * time.Second) // refills the single consumed token.
	if !b.Full() {
		t.Fatalf("Full() after refilling the consumed token = false, want true")
	}
}

func TestNewWithClockNilNowDefaultsToRealClock(t *testing.T) {
	b := NewWithClock(10, 1, nil)
	if !b.Allow() {
		t.Fatalf("Allow() on a fresh bucket with nil clock = false, want true")
	}
}

func TestAllowIsSafeForConcurrentCallers(t *testing.T) {
	const burst = 50
	b := New(0, burst) // qps=0 isolates this to a pure concurrent-drain count.

	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		granted int
	)
	// Many more callers than tokens: at most `burst` of them may win, and the
	// race detector must see no data race on the shared bucket state.
	for i := 0; i < burst*4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if b.Allow() {
				mu.Lock()
				granted++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	if granted != burst {
		t.Fatalf("granted = %d, want exactly %d (the burst capacity)", granted, burst)
	}
}
