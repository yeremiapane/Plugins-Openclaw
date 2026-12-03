package inmem

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// NOTE: the happy-path FSM behaviour of ConversationRepo/TurnRepo/MessageRepo
// (CreateConversation, GetConversation, GetByContext, TouchActivity,
// UpdateStatusAndActivity, ExpireIdle's sweep, CreateTurn, UpdateTurnStatus,
// InsertMessageIdempotent, GetMessage, ListByConversation ordering) is already
// exercised thoroughly and repeatedly as a real backing store in
// internal/conversation/service_test.go. The tests below deliberately avoid
// re-proving that and instead fill the direct repo-contract gaps: conflict/
// not-found edges, the CAS "no match" (false, nil) branches, ListStaleActive
// (which no other package exercises), and concurrency safety.

func TestCreateConversationConflicts(t *testing.T) {
	st := New()
	ctx := context.Background()
	c := domain.Conversation{ID: "conv_1", OwnerID: "own_1", PeerID: "peer_1", RemoteContextID: "ctx_1", Status: domain.ConversationActive}
	if _, err := st.Conversations().CreateConversation(ctx, c); err != nil {
		t.Fatalf("first create: %v", err)
	}

	t.Run("duplicate id", func(t *testing.T) {
		dup := c
		dup.RemoteContextID = "ctx_other"
		if _, err := st.Conversations().CreateConversation(ctx, dup); !errors.Is(err, domain.ErrConflict) {
			t.Fatalf("err = %v, want conflict", err)
		}
	})

	t.Run("duplicate (peer, context)", func(t *testing.T) {
		dup := c
		dup.ID = "conv_other"
		if _, err := st.Conversations().CreateConversation(ctx, dup); !errors.Is(err, domain.ErrConflict) {
			t.Fatalf("err = %v, want conflict", err)
		}
	})
}

func TestGetConversationNotFound(t *testing.T) {
	st := New()
	if _, err := st.Conversations().GetConversation(context.Background(), "conv_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func TestGetByContextNotFound(t *testing.T) {
	st := New()
	if _, err := st.Conversations().GetByContext(context.Background(), "peer_1", "ctx_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func TestUpdateStatusNotFound(t *testing.T) {
	st := New()
	if err := st.Conversations().UpdateStatus(context.Background(), "conv_missing", domain.ConversationClosed); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func TestTouchActivityNotFound(t *testing.T) {
	st := New()
	now := time.Now()
	if err := st.Conversations().TouchActivity(context.Background(), "conv_missing", now, now.Add(time.Hour)); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func seedConversation(t *testing.T, st *Store, id string, status domain.ConversationStatus, lastActivityAt time.Time) {
	t.Helper()
	if _, err := st.Conversations().CreateConversation(context.Background(), domain.Conversation{
		ID: id, OwnerID: "own_1", PeerID: "peer_1", RemoteContextID: id + "_ctx",
		Status: status, LastActivityAt: lastActivityAt, ExpiresAt: lastActivityAt.Add(time.Hour),
	}); err != nil {
		t.Fatalf("seed conversation %s: %v", id, err)
	}
}

func TestUpdateStatusAndActivity(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()

	t.Run("not found", func(t *testing.T) {
		_, err := st.Conversations().UpdateStatusAndActivity(ctx, "conv_missing", domain.ConversationActive, domain.ConversationWaitingClarification, now, now)
		if !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("err = %v, want not found", err)
		}
	})

	seedConversation(t, st, "conv_1", domain.ConversationActive, now)

	t.Run("expected status mismatch returns false, no mutation", func(t *testing.T) {
		ok, err := st.Conversations().UpdateStatusAndActivity(ctx, "conv_1", domain.ConversationClosed, domain.ConversationWaitingClarification, now, now)
		if err != nil {
			t.Fatalf("err = %v, want nil", err)
		}
		if ok {
			t.Fatalf("ok = true, want false on expected-status mismatch")
		}
		got, _ := st.Conversations().GetConversation(ctx, "conv_1")
		if got.Status != domain.ConversationActive {
			t.Fatalf("status mutated despite CAS mismatch: %s", got.Status)
		}
	})

	t.Run("matching expected status transitions", func(t *testing.T) {
		newExpiry := now.Add(2 * time.Hour)
		ok, err := st.Conversations().UpdateStatusAndActivity(ctx, "conv_1", domain.ConversationActive, domain.ConversationWaitingClarification, now, newExpiry)
		if err != nil || !ok {
			t.Fatalf("ok=%v err=%v, want true,nil", ok, err)
		}
		got, _ := st.Conversations().GetConversation(ctx, "conv_1")
		if got.Status != domain.ConversationWaitingClarification {
			t.Fatalf("status = %s, want waiting_clarification", got.Status)
		}
		if !got.ExpiresAt.Equal(newExpiry) {
			t.Fatalf("ExpiresAt = %v, want %v", got.ExpiresAt, newExpiry)
		}
	})
}

func TestExpireIfIdle(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()

	t.Run("not found", func(t *testing.T) {
		_, err := st.Conversations().ExpireIfIdle(ctx, "conv_missing", domain.ConversationActive, now)
		if !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("err = %v, want not found", err)
		}
	})

	t.Run("status mismatch returns false", func(t *testing.T) {
		seedConversation(t, st, "conv_status", domain.ConversationClosed, now.Add(-time.Hour))
		ok, err := st.Conversations().ExpireIfIdle(ctx, "conv_status", domain.ConversationActive, now)
		if err != nil || ok {
			t.Fatalf("ok=%v err=%v, want false,nil", ok, err)
		}
	})

	t.Run("recent activity after cutoff returns false", func(t *testing.T) {
		seedConversation(t, st, "conv_recent", domain.ConversationActive, now)
		ok, err := st.Conversations().ExpireIfIdle(ctx, "conv_recent", domain.ConversationActive, now.Add(-time.Minute))
		if err != nil || ok {
			t.Fatalf("ok=%v err=%v, want false,nil (activity is after cutoff)", ok, err)
		}
		got, _ := st.Conversations().GetConversation(ctx, "conv_recent")
		if got.Status != domain.ConversationActive {
			t.Fatalf("status mutated despite recent activity: %s", got.Status)
		}
	})

	t.Run("idle past cutoff expires", func(t *testing.T) {
		seedConversation(t, st, "conv_idle", domain.ConversationActive, now.Add(-time.Hour))
		ok, err := st.Conversations().ExpireIfIdle(ctx, "conv_idle", domain.ConversationActive, now)
		if err != nil || !ok {
			t.Fatalf("ok=%v err=%v, want true,nil", ok, err)
		}
		got, _ := st.Conversations().GetConversation(ctx, "conv_idle")
		if got.Status != domain.ConversationExpired {
			t.Fatalf("status = %s, want expired", got.Status)
		}
	})
}

func TestListExpiredRespectsStatusAndLimit(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()

	seedConversation(t, st, "conv_active_expired_1", domain.ConversationActive, now.Add(-2*time.Hour))
	seedConversation(t, st, "conv_active_expired_2", domain.ConversationActive, now.Add(-2*time.Hour))
	seedConversation(t, st, "conv_waiting_expired", domain.ConversationWaitingClarification, now.Add(-2*time.Hour))
	seedConversation(t, st, "conv_closed_not_swept", domain.ConversationClosed, now.Add(-2*time.Hour))
	seedConversation(t, st, "conv_active_not_expired", domain.ConversationActive, now)

	all, err := st.Conversations().ListExpired(ctx, now, 0)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(all) != 3 {
		t.Fatalf("len(all) = %d, want 3 (2 active-expired + 1 waiting-expired, excluding closed and not-yet-expired)", len(all))
	}

	limited, err := st.Conversations().ListExpired(ctx, now, 1)
	if err != nil {
		t.Fatalf("list limited: %v", err)
	}
	if len(limited) != 1 {
		t.Fatalf("len(limited) = %d, want 1", len(limited))
	}
}

func TestCreateTurnDuplicateConflict(t *testing.T) {
	st := New()
	ctx := context.Background()
	turn := domain.Turn{ID: "turn_1", ConversationID: "conv_1", Status: domain.TurnActive}
	if _, err := st.Turns().CreateTurn(ctx, turn); err != nil {
		t.Fatalf("first create: %v", err)
	}
	if _, err := st.Turns().CreateTurn(ctx, turn); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("second create err = %v, want conflict", err)
	}
}

func TestGetTurnNotFound(t *testing.T) {
	st := New()
	if _, err := st.Turns().GetTurn(context.Background(), "turn_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func TestUpdateTurnStatusNotFound(t *testing.T) {
	st := New()
	if err := st.Turns().UpdateTurnStatus(context.Background(), "turn_missing", domain.TurnCompleted); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

// TestUpdateActiveTurnStatusByConversationIsNoopWhenNoneActive proves the
// documented contract: when the conversation has no ACTIVE turn (e.g. already
// completed, or no turn at all), this is success, not ErrNotFound.
func TestUpdateActiveTurnStatusByConversationIsNoopWhenNoneActive(t *testing.T) {
	st := New()
	ctx := context.Background()

	if err := st.Turns().UpdateActiveTurnStatusByConversation(ctx, "conv_without_any_turn", domain.TurnExpired); err != nil {
		t.Fatalf("no-turn case err = %v, want nil", err)
	}

	if _, err := st.Turns().CreateTurn(ctx, domain.Turn{ID: "turn_1", ConversationID: "conv_1", Status: domain.TurnCompleted}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Turns().UpdateActiveTurnStatusByConversation(ctx, "conv_1", domain.TurnExpired); err != nil {
		t.Fatalf("already-completed case err = %v, want nil", err)
	}
	got, _ := st.Turns().GetTurn(ctx, "turn_1")
	if got.Status != domain.TurnCompleted {
		t.Fatalf("status = %s, want unchanged completed (only ACTIVE turns transition)", got.Status)
	}
}

func TestUpdateActiveTurnStatusByConversationTransitionsOnlyActive(t *testing.T) {
	st := New()
	ctx := context.Background()
	if _, err := st.Turns().CreateTurn(ctx, domain.Turn{ID: "turn_active", ConversationID: "conv_1", Status: domain.TurnActive}); err != nil {
		t.Fatalf("seed active: %v", err)
	}
	if _, err := st.Turns().CreateTurn(ctx, domain.Turn{ID: "turn_done", ConversationID: "conv_1", Status: domain.TurnCompleted}); err != nil {
		t.Fatalf("seed completed: %v", err)
	}
	if err := st.Turns().UpdateActiveTurnStatusByConversation(ctx, "conv_1", domain.TurnExpired); err != nil {
		t.Fatalf("update: %v", err)
	}
	active, _ := st.Turns().GetTurn(ctx, "turn_active")
	if active.Status != domain.TurnExpired {
		t.Fatalf("active turn status = %s, want expired", active.Status)
	}
	done, _ := st.Turns().GetTurn(ctx, "turn_done")
	if done.Status != domain.TurnCompleted {
		t.Fatalf("completed turn status = %s, want unchanged completed", done.Status)
	}
}

// TestListStaleActive is not exercised by any other package's tests: it
// backs the turn-timeout sweep directly.
func TestListStaleActive(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	cutoff := now.Add(-time.Hour)

	if _, err := st.Turns().CreateTurn(ctx, domain.Turn{ID: "turn_stale", ConversationID: "conv_1", Status: domain.TurnActive, CreatedAt: now.Add(-2 * time.Hour)}); err != nil {
		t.Fatalf("seed stale: %v", err)
	}
	if _, err := st.Turns().CreateTurn(ctx, domain.Turn{ID: "turn_fresh", ConversationID: "conv_1", Status: domain.TurnActive, CreatedAt: now}); err != nil {
		t.Fatalf("seed fresh: %v", err)
	}
	if _, err := st.Turns().CreateTurn(ctx, domain.Turn{ID: "turn_stale_done", ConversationID: "conv_1", Status: domain.TurnCompleted, CreatedAt: now.Add(-2 * time.Hour)}); err != nil {
		t.Fatalf("seed stale-but-completed: %v", err)
	}

	stale, err := st.Turns().ListStaleActive(ctx, cutoff, 0)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(stale) != 1 || stale[0].ID != "turn_stale" {
		t.Fatalf("stale = %+v, want [turn_stale]", stale)
	}

	limited, err := st.Turns().ListStaleActive(ctx, cutoff, 1)
	if err != nil {
		t.Fatalf("list limited: %v", err)
	}
	if len(limited) != 1 {
		t.Fatalf("len(limited) = %d, want 1", len(limited))
	}
}

// TestInsertMessageIdempotentConflictOnReusedID covers the second (less
// common) branch of InsertMessageIdempotent: the (conversation, idempotency)
// pair is new, but the message ID itself collides with an existing row under
// a different idempotency key. That must fail with ErrConflict rather than
// silently overwrite the existing row.
func TestInsertMessageIdempotentConflictOnReusedID(t *testing.T) {
	st := New()
	ctx := context.Background()
	if _, _, err := st.Messages().InsertMessageIdempotent(ctx, domain.Message{ID: "msg_1", ConversationID: "conv_1", IdempotencyKey: "k1"}); err != nil {
		t.Fatalf("first insert: %v", err)
	}
	_, inserted, err := st.Messages().InsertMessageIdempotent(ctx, domain.Message{ID: "msg_1", ConversationID: "conv_1", IdempotencyKey: "k2"})
	if !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("err = %v, want conflict", err)
	}
	if inserted {
		t.Fatalf("inserted = true, want false")
	}
}

func TestInsertMessageIdempotentDuplicateKeyReturnsExistingNotInserted(t *testing.T) {
	st := New()
	ctx := context.Background()
	first, inserted, err := st.Messages().InsertMessageIdempotent(ctx, domain.Message{ID: "msg_1", ConversationID: "conv_1", IdempotencyKey: "k1", Kind: "QUESTION"})
	if err != nil || !inserted {
		t.Fatalf("first insert inserted=%v err=%v, want true,nil", inserted, err)
	}
	second, inserted, err := st.Messages().InsertMessageIdempotent(ctx, domain.Message{ID: "msg_2", ConversationID: "conv_1", IdempotencyKey: "k1", Kind: "ANSWER"})
	if err != nil {
		t.Fatalf("second insert: %v", err)
	}
	if inserted {
		t.Fatalf("inserted = true, want false on duplicate key")
	}
	if second.ID != first.ID || second.Kind != first.Kind {
		t.Fatalf("second = %+v, want the original stored row %+v", second, first)
	}
}

func TestGetMessageNotFound(t *testing.T) {
	st := New()
	if _, err := st.Messages().GetMessage(context.Background(), "msg_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

// TestListByConversationTieBreaksByID proves the documented ordering
// contract holds even when two messages share the exact same CreatedAt
// (a real possibility with coarse clock resolution): ties break by ID.
func TestListByConversationTieBreaksByID(t *testing.T) {
	st := New()
	ctx := context.Background()
	same := time.Now()
	if _, _, err := st.Messages().InsertMessageIdempotent(ctx, domain.Message{ID: "msg_b", ConversationID: "conv_1", IdempotencyKey: "kb", CreatedAt: same}); err != nil {
		t.Fatalf("insert b: %v", err)
	}
	if _, _, err := st.Messages().InsertMessageIdempotent(ctx, domain.Message{ID: "msg_a", ConversationID: "conv_1", IdempotencyKey: "ka", CreatedAt: same}); err != nil {
		t.Fatalf("insert a: %v", err)
	}
	got, err := st.Messages().ListByConversation(ctx, "conv_1")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 2 || got[0].ID != "msg_a" || got[1].ID != "msg_b" {
		t.Fatalf("order = %v, want [msg_a msg_b] (ID tie-break on equal CreatedAt)", []string{got[0].ID, got[1].ID})
	}
}

func TestListByConversationEmptyForUnknownConversation(t *testing.T) {
	st := New()
	got, err := st.Messages().ListByConversation(context.Background(), "conv_missing")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("len(got) = %d, want 0", len(got))
	}
}

// TestConversationRepoConcurrentCASNoLostUpdates races many goroutines'
// UpdateStatusAndActivity calls, each with a DIFFERENT expectedStatus, against
// the same conversation row: across all callers exactly one CAS must observe
// its expected status and succeed, since each state transition changes the
// status away from what the next contender expects. Run with -race.
func TestConversationRepoConcurrentCASNoLostUpdates(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	seedConversation(t, st, "conv_1", domain.ConversationActive, now)

	const n = 20
	var wg sync.WaitGroup
	var mu sync.Mutex
	trueCount := 0
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			// Every goroutine races on the SAME expected->next transition; only
			// one can observe status still == Active before anyone flips it.
			ok, err := st.Conversations().UpdateStatusAndActivity(ctx, "conv_1", domain.ConversationActive, domain.ConversationWaitingClarification, now, now.Add(time.Hour))
			if err != nil {
				t.Errorf("unexpected error: %v", err)
				return
			}
			if ok {
				mu.Lock()
				trueCount++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	if trueCount != 1 {
		t.Fatalf("trueCount = %d, want exactly 1 (CAS must not lose or double-apply the transition)", trueCount)
	}
}

// TestGuardNonceAndMessageConcurrentInsertOnlyOneWinner reuses
// InsertMessageIdempotent's per-(conversation,key) uniqueness as a
// concurrency target: many goroutines inserting the SAME idempotency key must
// yield exactly one inserted=true.
func TestInsertMessageIdempotentConcurrentOnlyOneInserted(t *testing.T) {
	st := New()
	ctx := context.Background()

	const n = 50
	var wg sync.WaitGroup
	var mu sync.Mutex
	insertedCount := 0
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, inserted, err := st.Messages().InsertMessageIdempotent(ctx, domain.Message{
				ID:             domain.NewID(domain.PrefixMessage),
				ConversationID: "conv_1",
				IdempotencyKey: "shared-key",
			})
			if err != nil {
				t.Errorf("unexpected error: %v", err)
				return
			}
			if inserted {
				mu.Lock()
				insertedCount++
				mu.Unlock()
			}
		}(i)
	}
	wg.Wait()

	if insertedCount != 1 {
		t.Fatalf("insertedCount = %d, want exactly 1", insertedCount)
	}
}

func TestDeferExpiryOnlyMovesTheDeadlineForward(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	seedConversation(t, st, "conv_defer", domain.ConversationActive, now)
	got, _ := st.Conversations().GetConversation(ctx, "conv_defer")
	later := got.ExpiresAt.Add(time.Hour)
	if err := st.Conversations().DeferExpiry(ctx, "conv_defer", domain.ConversationActive, later); err != nil {
		t.Fatal(err)
	}
	got, _ = st.Conversations().GetConversation(ctx, "conv_defer")
	if !got.ExpiresAt.Equal(later) {
		t.Fatalf("ExpiresAt = %v, want %v", got.ExpiresAt, later)
	}
	if err := st.Conversations().DeferExpiry(ctx, "conv_defer", domain.ConversationActive, now); err != nil {
		t.Fatal(err)
	}
	got, _ = st.Conversations().GetConversation(ctx, "conv_defer")
	if !got.ExpiresAt.Equal(later) {
		t.Fatalf("deadline moved backward to %v", got.ExpiresAt)
	}
	if err := st.Conversations().DeferExpiry(ctx, "conv_defer", domain.ConversationClosed, later.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	got, _ = st.Conversations().GetConversation(ctx, "conv_defer")
	if !got.ExpiresAt.Equal(later) {
		t.Fatal("status mismatch still moved the deadline")
	}
	if err := st.Conversations().DeferExpiry(ctx, "conv_none", domain.ConversationActive, later); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}
