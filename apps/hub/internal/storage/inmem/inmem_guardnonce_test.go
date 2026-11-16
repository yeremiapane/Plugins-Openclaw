package inmem

import (
	"context"
	"sync"
	"testing"
	"time"
)

// NOTE: the GuardNonceRepo contract ("exactly one concurrent caller may
// consume a nonce key before its expiry") is NOT exercised anywhere else in
// the rebuild: internal/auth's own tests (peerauth_test.go) use a separate,
// unrelated nonceStore type for replay protection, not this repo. These are
// the only tests of inmem's ConsumeGuardNonce.

func TestConsumeGuardNonceFirstUseSucceeds(t *testing.T) {
	st := New()
	now := time.Now()
	consumed, err := st.GuardNonces().ConsumeGuardNonce(context.Background(), "key_1", now, now.Add(time.Minute))
	if err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
	if !consumed {
		t.Fatalf("consumed = false, want true on first use")
	}
}

func TestConsumeGuardNonceReplayRejected(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	expiresAt := now.Add(time.Minute)

	first, err := st.GuardNonces().ConsumeGuardNonce(ctx, "key_1", now, expiresAt)
	if err != nil || !first {
		t.Fatalf("first consumed=%v err=%v, want true,nil", first, err)
	}
	// Replay before expiry, even from a "later" call, must be rejected.
	second, err := st.GuardNonces().ConsumeGuardNonce(ctx, "key_1", now.Add(time.Second), expiresAt)
	if err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
	if second {
		t.Fatalf("consumed = true on replay, want false")
	}
}

// TestConsumeGuardNonceExpiredKeyIsReusable proves an expired key is swept
// opportunistically and a fresh ConsumeGuardNonce call with the same key
// string, after expiry, succeeds again (the window has genuinely closed and
// reopened with a new nonce value in practice, but the repo itself only
// tracks the key string + expiry it was given).
func TestConsumeGuardNonceExpiredKeyIsReusable(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	expiresAt := now.Add(time.Minute)

	if _, err := st.GuardNonces().ConsumeGuardNonce(ctx, "key_1", now, expiresAt); err != nil {
		t.Fatalf("first consume: %v", err)
	}
	afterExpiry := expiresAt.Add(time.Second)
	again, err := st.GuardNonces().ConsumeGuardNonce(ctx, "key_1", afterExpiry, afterExpiry.Add(time.Minute))
	if err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
	if !again {
		t.Fatalf("consumed = false after expiry, want true (expired entries do not block reuse)")
	}
}

// TestConsumeGuardNonceSweepDoesNotAffectLiveKeys proves the opportunistic
// expiry sweep inside ConsumeGuardNonce only removes keys that have actually
// expired relative to "now", never a still-live key belonging to a different
// nonce.
func TestConsumeGuardNonceSweepDoesNotAffectLiveKeys(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()

	if _, err := st.GuardNonces().ConsumeGuardNonce(ctx, "key_short_lived", now, now.Add(time.Second)); err != nil {
		t.Fatalf("consume short-lived: %v", err)
	}
	if _, err := st.GuardNonces().ConsumeGuardNonce(ctx, "key_long_lived", now, now.Add(time.Hour)); err != nil {
		t.Fatalf("consume long-lived: %v", err)
	}

	// Advance past the short-lived key's expiry; the sweep triggered by this
	// call must remove key_short_lived but must not touch key_long_lived.
	laterNow := now.Add(2 * time.Second)
	if _, err := st.GuardNonces().ConsumeGuardNonce(ctx, "key_unrelated", laterNow, laterNow.Add(time.Minute)); err != nil {
		t.Fatalf("consume unrelated (triggers sweep): %v", err)
	}

	// key_long_lived must still be rejected as a replay (i.e. it survived the
	// sweep and is still tracked).
	stillBlocked, err := st.GuardNonces().ConsumeGuardNonce(ctx, "key_long_lived", laterNow, laterNow.Add(time.Hour))
	if err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
	if stillBlocked {
		t.Fatalf("key_long_lived consumable again, want still blocked (must not have been swept)")
	}

	// key_short_lived, having expired and been swept, is consumable again.
	reusable, err := st.GuardNonces().ConsumeGuardNonce(ctx, "key_short_lived", laterNow, laterNow.Add(time.Minute))
	if err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
	if !reusable {
		t.Fatalf("key_short_lived not consumable after expiry+sweep, want true")
	}
}

// TestConsumeGuardNonceConcurrentOnlyOneWinner is the critical replay-
// protection property under concurrency: of many goroutines racing to
// consume the SAME nonce key before it expires, exactly one may succeed.
// Storage errors (none expected here) must fail the guard closed at the
// authentication layer per the interface doc; this test only asserts the
// single-winner invariant. Run with -race.
func TestConsumeGuardNonceConcurrentOnlyOneWinner(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	expiresAt := now.Add(time.Minute)

	const n = 50
	var wg sync.WaitGroup
	var mu sync.Mutex
	wins := 0
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			consumed, err := st.GuardNonces().ConsumeGuardNonce(ctx, "shared-key", now, expiresAt)
			if err != nil {
				t.Errorf("unexpected error: %v", err)
				return
			}
			if consumed {
				mu.Lock()
				wins++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	if wins != 1 {
		t.Fatalf("wins = %d, want exactly 1", wins)
	}
}
