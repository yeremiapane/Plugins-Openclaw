package inmem

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestMintInviteDuplicateIDConflict(t *testing.T) {
	st := New()
	ctx := context.Background()
	inv := domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: []byte("th-1")}
	if _, err := st.Invites().MintInvite(ctx, inv); err != nil {
		t.Fatalf("first mint: %v", err)
	}
	dup := inv
	dup.TokenHash = []byte("th-2") // distinct hash, same id
	if _, err := st.Invites().MintInvite(ctx, dup); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("duplicate id err = %v, want conflict", err)
	}
}

func TestMintInviteDuplicateTokenHashConflict(t *testing.T) {
	st := New()
	ctx := context.Background()
	if _, err := st.Invites().MintInvite(ctx, domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: []byte("th-shared")}); err != nil {
		t.Fatalf("first mint: %v", err)
	}
	_, err := st.Invites().MintInvite(ctx, domain.Invite{ID: "inv_2", OwnerID: "own_1", TokenHash: []byte("th-shared")})
	if !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("duplicate token hash err = %v, want conflict", err)
	}
}

func TestGetInviteNotFound(t *testing.T) {
	st := New()
	if _, err := st.Invites().GetInvite(context.Background(), "inv_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func TestRedeemInviteAtomicNotFound(t *testing.T) {
	st := New()
	_, err := st.Invites().RedeemInviteAtomic(context.Background(), []byte("no-such-hash"), time.Now())
	if !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func TestRedeemInviteAtomicStateMachine(t *testing.T) {
	now := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)

	t.Run("success", func(t *testing.T) {
		st := New()
		ctx := context.Background()
		th := []byte("th-ok")
		if _, err := st.Invites().MintInvite(ctx, domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: th, ExpiresAt: now.Add(time.Hour)}); err != nil {
			t.Fatalf("mint: %v", err)
		}
		got, err := st.Invites().RedeemInviteAtomic(ctx, th, now)
		if err != nil {
			t.Fatalf("redeem: %v", err)
		}
		if got.RedeemedAt == nil || !got.RedeemedAt.Equal(now) {
			t.Fatalf("RedeemedAt = %v, want %v", got.RedeemedAt, now)
		}
	})

	t.Run("already redeemed is conflict", func(t *testing.T) {
		st := New()
		ctx := context.Background()
		th := []byte("th-redeemed-twice")
		if _, err := st.Invites().MintInvite(ctx, domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: th, ExpiresAt: now.Add(time.Hour)}); err != nil {
			t.Fatalf("mint: %v", err)
		}
		if _, err := st.Invites().RedeemInviteAtomic(ctx, th, now); err != nil {
			t.Fatalf("first redeem: %v", err)
		}
		if _, err := st.Invites().RedeemInviteAtomic(ctx, th, now.Add(time.Minute)); !errors.Is(err, domain.ErrConflict) {
			t.Fatalf("second redeem err = %v, want conflict", err)
		}
	})

	t.Run("revoked is rejected", func(t *testing.T) {
		st := New()
		ctx := context.Background()
		th := []byte("th-revoked")
		if _, err := st.Invites().MintInvite(ctx, domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: th, ExpiresAt: now.Add(time.Hour)}); err != nil {
			t.Fatalf("mint: %v", err)
		}
		if err := st.Invites().RevokeInvite(ctx, "inv_1", now); err != nil {
			t.Fatalf("revoke: %v", err)
		}
		if _, err := st.Invites().RedeemInviteAtomic(ctx, th, now); !errors.Is(err, domain.ErrRevoked) {
			t.Fatalf("redeem revoked err = %v, want revoked", err)
		}
	})

	t.Run("expired is rejected", func(t *testing.T) {
		st := New()
		ctx := context.Background()
		th := []byte("th-expired")
		if _, err := st.Invites().MintInvite(ctx, domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: th, ExpiresAt: now.Add(-time.Minute)}); err != nil {
			t.Fatalf("mint: %v", err)
		}
		if _, err := st.Invites().RedeemInviteAtomic(ctx, th, now); !errors.Is(err, domain.ErrExpired) {
			t.Fatalf("redeem expired err = %v, want expired", err)
		}
	})

	t.Run("zero ExpiresAt never expires", func(t *testing.T) {
		st := New()
		ctx := context.Background()
		th := []byte("th-no-expiry")
		if _, err := st.Invites().MintInvite(ctx, domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: th}); err != nil {
			t.Fatalf("mint: %v", err)
		}
		if _, err := st.Invites().RedeemInviteAtomic(ctx, th, now.Add(100*365*24*time.Hour)); err != nil {
			t.Fatalf("redeem with zero ExpiresAt err = %v, want success", err)
		}
	})
}

func TestRevokeInviteNotFound(t *testing.T) {
	st := New()
	if err := st.Invites().RevokeInvite(context.Background(), "inv_missing", time.Now()); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func TestRevokeInviteAlreadyRedeemedRejected(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	th := []byte("th-revoke-after-redeem")
	if _, err := st.Invites().MintInvite(ctx, domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: th, ExpiresAt: now.Add(time.Hour)}); err != nil {
		t.Fatalf("mint: %v", err)
	}
	if _, err := st.Invites().RedeemInviteAtomic(ctx, th, now); err != nil {
		t.Fatalf("redeem: %v", err)
	}
	if err := st.Invites().RevokeInvite(ctx, "inv_1", now); !errors.Is(err, domain.ErrInvalidState) {
		t.Fatalf("revoke after redeem err = %v, want invalid state", err)
	}
}

func TestRevokeInviteSuccess(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	if _, err := st.Invites().MintInvite(ctx, domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: []byte("th-1")}); err != nil {
		t.Fatalf("mint: %v", err)
	}
	if err := st.Invites().RevokeInvite(ctx, "inv_1", now); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	got, err := st.Invites().GetInvite(ctx, "inv_1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.RevokedAt == nil || !got.RevokedAt.Equal(now) {
		t.Fatalf("RevokedAt = %v, want %v", got.RevokedAt, now)
	}
}

// TestRedeemInviteAtomicConcurrentSingleWinner is the single-use choke point's
// core guarantee: of many concurrent redeem attempts against the same token
// hash, exactly one must succeed; every other caller must observe the
// now-redeemed state (ErrConflict), never a silent double-redeem. Run with
// -race.
func TestRedeemInviteAtomicConcurrentSingleWinner(t *testing.T) {
	st := New()
	ctx := context.Background()
	th := []byte("th-race")
	now := time.Now()
	if _, err := st.Invites().MintInvite(ctx, domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: th, ExpiresAt: now.Add(time.Hour)}); err != nil {
		t.Fatalf("mint: %v", err)
	}

	const n = 50
	var wg sync.WaitGroup
	var mu sync.Mutex
	successes, conflicts := 0, 0
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := st.Invites().RedeemInviteAtomic(ctx, th, now)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				successes++
			case errors.Is(err, domain.ErrConflict):
				conflicts++
			default:
				t.Errorf("unexpected redeem error: %v", err)
			}
		}()
	}
	wg.Wait()

	if successes != 1 {
		t.Fatalf("successes = %d, want exactly 1", successes)
	}
	if conflicts != n-1 {
		t.Fatalf("conflicts = %d, want %d", conflicts, n-1)
	}
}
