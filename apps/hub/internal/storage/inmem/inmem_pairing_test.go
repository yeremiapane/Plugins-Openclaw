package inmem

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestCreatePairingDuplicateConflict(t *testing.T) {
	st := New()
	ctx := context.Background()
	p := domain.Pairing{ID: "pair_1", OwnerID: "own_1", ProposedPeerID: "peer_1", State: domain.PairingInvited}
	if _, err := st.Pairings().CreatePairing(ctx, p); err != nil {
		t.Fatalf("first create: %v", err)
	}
	if _, err := st.Pairings().CreatePairing(ctx, p); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("second create err = %v, want conflict", err)
	}
}

func TestGetPairingNotFound(t *testing.T) {
	st := New()
	if _, err := st.Pairings().GetPairing(context.Background(), "pair_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func TestListPairingsByOwnerNonTerminalFilter(t *testing.T) {
	st := New()
	ctx := context.Background()
	seed := []domain.Pairing{
		{ID: "pair_1", OwnerID: "own_a", ProposedPeerID: "peer_1", State: domain.PairingInvited},
		{ID: "pair_2", OwnerID: "own_a", ProposedPeerID: "peer_2", State: domain.PairingActive},
		{ID: "pair_3", OwnerID: "own_a", ProposedPeerID: "peer_3", State: domain.PairingRejected},
		{ID: "pair_4", OwnerID: "own_b", ProposedPeerID: "peer_4", State: domain.PairingInvited},
	}
	for _, p := range seed {
		if _, err := st.Pairings().CreatePairing(ctx, p); err != nil {
			t.Fatalf("seed %s: %v", p.ID, err)
		}
	}

	all, err := st.Pairings().ListPairingsByOwner(ctx, "own_a", false)
	if err != nil {
		t.Fatalf("list all: %v", err)
	}
	if len(all) != 3 {
		t.Fatalf("len(all) = %d, want 3", len(all))
	}

	nonTerminal, err := st.Pairings().ListPairingsByOwner(ctx, "own_a", true)
	if err != nil {
		t.Fatalf("list non-terminal: %v", err)
	}
	if len(nonTerminal) != 1 || nonTerminal[0].ID != "pair_1" {
		t.Fatalf("non-terminal = %+v, want [pair_1]", nonTerminal)
	}
}

func TestRecordApprovalValidation(t *testing.T) {
	st := New()
	ctx := context.Background()

	t.Run("invalid actor side rejected", func(t *testing.T) {
		err := st.Pairings().RecordApproval(ctx, domain.PairingApproval{ID: "appr_1", PairingID: "pair_1", ActorSide: "NOT_A_SIDE"})
		if !errors.Is(err, domain.ErrValidation) {
			t.Fatalf("err = %v, want validation", err)
		}
	})

	t.Run("unknown pairing is not found", func(t *testing.T) {
		err := st.Pairings().RecordApproval(ctx, domain.PairingApproval{ID: "appr_1", PairingID: "pair_missing", ActorSide: domain.ActorOwnerA})
		if !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("err = %v, want not found", err)
		}
	})

	t.Run("duplicate same-side approval conflicts", func(t *testing.T) {
		if _, err := st.Pairings().CreatePairing(ctx, domain.Pairing{ID: "pair_dup", OwnerID: "own_1", ProposedPeerID: "peer_1", State: domain.PairingInvited}); err != nil {
			t.Fatalf("seed pairing: %v", err)
		}
		a := domain.PairingApproval{ID: "appr_1", PairingID: "pair_dup", ActorSide: domain.ActorOwnerB, ApprovedAt: time.Now()}
		if err := st.Pairings().RecordApproval(ctx, a); err != nil {
			t.Fatalf("first approval: %v", err)
		}
		a2 := a
		a2.ID = "appr_2"
		if err := st.Pairings().RecordApproval(ctx, a2); !errors.Is(err, domain.ErrConflict) {
			t.Fatalf("duplicate side err = %v, want conflict", err)
		}
	})
}

// TestRecordApprovalDrivesDocumentedStateTransitions proves the two
// documented state transitions: OWNER_B's approval advances a pre-B-approval
// pairing to pending_a_approval, and OWNER_A's approval from pending_a_approval
// advances it to mutually_verified.
func TestRecordApprovalDrivesDocumentedStateTransitions(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	if _, err := st.Pairings().CreatePairing(ctx, domain.Pairing{ID: "pair_1", OwnerID: "own_1", ProposedPeerID: "peer_1", State: domain.PairingJoinRequested}); err != nil {
		t.Fatalf("seed pairing: %v", err)
	}

	if err := st.Pairings().RecordApproval(ctx, domain.PairingApproval{ID: "appr_b", PairingID: "pair_1", ActorSide: domain.ActorOwnerB, ApprovedAt: now}); err != nil {
		t.Fatalf("B approval: %v", err)
	}
	got, err := st.Pairings().GetPairing(ctx, "pair_1")
	if err != nil {
		t.Fatalf("get after B: %v", err)
	}
	if got.State != domain.PairingPendingAApproval {
		t.Fatalf("state after B approval = %s, want pending_a_approval", got.State)
	}
	if got.BApprovedAt == nil || !got.BApprovedAt.Equal(now) {
		t.Fatalf("BApprovedAt = %v, want %v", got.BApprovedAt, now)
	}

	if err := st.Pairings().RecordApproval(ctx, domain.PairingApproval{ID: "appr_a", PairingID: "pair_1", ActorSide: domain.ActorOwnerA, ApprovedAt: now}); err != nil {
		t.Fatalf("A approval: %v", err)
	}
	got, err = st.Pairings().GetPairing(ctx, "pair_1")
	if err != nil {
		t.Fatalf("get after A: %v", err)
	}
	if got.State != domain.PairingMutuallyVerified {
		t.Fatalf("state after A approval = %s, want mutually_verified", got.State)
	}
	if got.AApprovedAt == nil || !got.AApprovedAt.Equal(now) {
		t.Fatalf("AApprovedAt = %v, want %v", got.AApprovedAt, now)
	}
}

// seedApprovedPairing creates a pairing + its proposed peer and records both
// sides' approvals, leaving the pairing in state mutually_verified, ready for
// ActivateIfBothApproved. Shared setup for the activation tests below.
func seedApprovedPairing(t *testing.T, st *Store, pairingID, peerID string, expiresAt time.Time) {
	t.Helper()
	ctx := context.Background()
	if _, err := st.Peers().CreatePeer(ctx, domain.Peer{ID: peerID, OwnerID: "own_1", Status: domain.PeerMutuallyVerified}); err != nil {
		t.Fatalf("seed peer: %v", err)
	}
	if _, err := st.Pairings().CreatePairing(ctx, domain.Pairing{
		ID: pairingID, OwnerID: "own_1", ProposedPeerID: peerID, State: domain.PairingJoinRequested, ExpiresAt: expiresAt,
	}); err != nil {
		t.Fatalf("seed pairing: %v", err)
	}
	now := time.Now()
	if err := st.Pairings().RecordApproval(ctx, domain.PairingApproval{ID: pairingID + "_appr_b", PairingID: pairingID, ActorSide: domain.ActorOwnerB, ApprovedAt: now}); err != nil {
		t.Fatalf("B approval: %v", err)
	}
	if err := st.Pairings().RecordApproval(ctx, domain.PairingApproval{ID: pairingID + "_appr_a", PairingID: pairingID, ActorSide: domain.ActorOwnerA, ApprovedAt: now}); err != nil {
		t.Fatalf("A approval: %v", err)
	}
}

func TestActivateIfBothApprovedSuccess(t *testing.T) {
	st := New()
	seedApprovedPairing(t, st, "pair_1", "peer_1", time.Now().Add(time.Hour))
	ctx := context.Background()

	peer, err := st.Pairings().ActivateIfBothApproved(ctx, "pair_1", time.Now())
	if err != nil {
		t.Fatalf("activate: %v", err)
	}
	if peer.Status != domain.PeerActive {
		t.Fatalf("peer status = %s, want active", peer.Status)
	}
	gotPairing, err := st.Pairings().GetPairing(ctx, "pair_1")
	if err != nil {
		t.Fatalf("get pairing: %v", err)
	}
	if gotPairing.State != domain.PairingActive {
		t.Fatalf("pairing state = %s, want active", gotPairing.State)
	}
	if gotPairing.ActivatedAt == nil {
		t.Fatalf("ActivatedAt not stamped")
	}
	gotPeer, err := st.Peers().GetPeer(ctx, "peer_1")
	if err != nil || gotPeer.Status != domain.PeerActive {
		t.Fatalf("stored peer status = %v err=%v, want active", gotPeer.Status, err)
	}
}

func TestActivateIfBothApprovedNotFound(t *testing.T) {
	st := New()
	if _, err := st.Pairings().ActivateIfBothApproved(context.Background(), "pair_missing", time.Now()); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func TestActivateIfBothApprovedTerminalStatesRejected(t *testing.T) {
	for _, state := range []domain.PairingState{domain.PairingRejected, domain.PairingRevoked, domain.PairingExpired} {
		t.Run(string(state), func(t *testing.T) {
			st := New()
			ctx := context.Background()
			if _, err := st.Pairings().CreatePairing(ctx, domain.Pairing{ID: "pair_1", OwnerID: "own_1", ProposedPeerID: "peer_1", State: state}); err != nil {
				t.Fatalf("seed: %v", err)
			}
			if _, err := st.Pairings().ActivateIfBothApproved(ctx, "pair_1", time.Now()); !errors.Is(err, domain.ErrInvalidState) {
				t.Fatalf("err = %v, want invalid state", err)
			}
		})
	}
}

func TestActivateIfBothApprovedAlreadyActiveConflict(t *testing.T) {
	st := New()
	seedApprovedPairing(t, st, "pair_1", "peer_1", time.Now().Add(time.Hour))
	ctx := context.Background()
	if _, err := st.Pairings().ActivateIfBothApproved(ctx, "pair_1", time.Now()); err != nil {
		t.Fatalf("first activate: %v", err)
	}
	if _, err := st.Pairings().ActivateIfBothApproved(ctx, "pair_1", time.Now()); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("second activate err = %v, want conflict", err)
	}
}

func TestActivateIfBothApprovedExpiredRejected(t *testing.T) {
	st := New()
	past := time.Now().Add(-time.Hour)
	seedApprovedPairing(t, st, "pair_1", "peer_1", past)
	if _, err := st.Pairings().ActivateIfBothApproved(context.Background(), "pair_1", time.Now()); !errors.Is(err, domain.ErrExpired) {
		t.Fatalf("err = %v, want expired", err)
	}
}

func TestActivateIfBothApprovedIncompleteApprovalRejected(t *testing.T) {
	st := New()
	ctx := context.Background()
	if _, err := st.Peers().CreatePeer(ctx, domain.Peer{ID: "peer_1", OwnerID: "own_1", Status: domain.PeerPendingA}); err != nil {
		t.Fatalf("seed peer: %v", err)
	}
	if _, err := st.Pairings().CreatePairing(ctx, domain.Pairing{ID: "pair_1", OwnerID: "own_1", ProposedPeerID: "peer_1", State: domain.PairingPendingAApproval, ExpiresAt: time.Now().Add(time.Hour)}); err != nil {
		t.Fatalf("seed pairing: %v", err)
	}
	// Only OWNER_B has approved; OWNER_A has not.
	if err := st.Pairings().RecordApproval(ctx, domain.PairingApproval{ID: "appr_b", PairingID: "pair_1", ActorSide: domain.ActorOwnerB, ApprovedAt: time.Now()}); err != nil {
		t.Fatalf("B approval: %v", err)
	}
	if _, err := st.Pairings().ActivateIfBothApproved(ctx, "pair_1", time.Now()); !errors.Is(err, domain.ErrNotApproved) {
		t.Fatalf("err = %v, want not approved", err)
	}
}

// TestActivateIfBothApprovedMissingProposedPeerNotFound documents the
// contract's fail-closed behaviour when ProposedPeerID does not resolve to a
// real peer row at activation time (should never happen via the real
// enrollment.Service, which always creates the peer row before the pairing,
// but the repo itself must still fail closed rather than panic or silently
// activate a nonexistent peer).
func TestActivateIfBothApprovedMissingProposedPeerNotFound(t *testing.T) {
	st := New()
	ctx := context.Background()
	if _, err := st.Pairings().CreatePairing(ctx, domain.Pairing{ID: "pair_1", OwnerID: "own_1", ProposedPeerID: "peer_ghost", State: domain.PairingJoinRequested, ExpiresAt: time.Now().Add(time.Hour)}); err != nil {
		t.Fatalf("seed pairing: %v", err)
	}
	now := time.Now()
	if err := st.Pairings().RecordApproval(ctx, domain.PairingApproval{ID: "appr_b", PairingID: "pair_1", ActorSide: domain.ActorOwnerB, ApprovedAt: now}); err != nil {
		t.Fatalf("B approval: %v", err)
	}
	if err := st.Pairings().RecordApproval(ctx, domain.PairingApproval{ID: "appr_a", PairingID: "pair_1", ActorSide: domain.ActorOwnerA, ApprovedAt: now}); err != nil {
		t.Fatalf("A approval: %v", err)
	}
	if _, err := st.Pairings().ActivateIfBothApproved(ctx, "pair_1", time.Now()); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found (missing proposed peer)", err)
	}
}

func TestRejectPairing(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	if err := st.Pairings().RejectPairing(ctx, "pair_missing", now); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}
	if _, err := st.Pairings().CreatePairing(ctx, domain.Pairing{ID: "pair_1", OwnerID: "own_1", ProposedPeerID: "peer_1", State: domain.PairingInvited}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Pairings().RejectPairing(ctx, "pair_1", now); err != nil {
		t.Fatalf("reject: %v", err)
	}
	got, err := st.Pairings().GetPairing(ctx, "pair_1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.State != domain.PairingRejected {
		t.Fatalf("state = %s, want rejected", got.State)
	}
	if got.RejectedAt == nil || !got.RejectedAt.Equal(now) {
		t.Fatalf("RejectedAt = %v, want %v", got.RejectedAt, now)
	}
}

func TestRevokePairing(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	if err := st.Pairings().RevokePairing(ctx, "pair_missing", now); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}
	if _, err := st.Pairings().CreatePairing(ctx, domain.Pairing{ID: "pair_1", OwnerID: "own_1", ProposedPeerID: "peer_1", State: domain.PairingActive}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Pairings().RevokePairing(ctx, "pair_1", now); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	got, err := st.Pairings().GetPairing(ctx, "pair_1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.State != domain.PairingRevoked {
		t.Fatalf("state = %s, want revoked", got.State)
	}
	if got.RevokedAt == nil || !got.RevokedAt.Equal(now) {
		t.Fatalf("RevokedAt = %v, want %v", got.RevokedAt, now)
	}
}

// TestRecordApprovalConcurrentSameSideOnlyOneWins proves the "a second
// approval for the same (pairing, actor_side) MUST fail with ErrConflict"
// contract holds under concurrency, not just sequential calls.
func TestRecordApprovalConcurrentSameSideOnlyOneWins(t *testing.T) {
	st := New()
	ctx := context.Background()
	if _, err := st.Pairings().CreatePairing(ctx, domain.Pairing{ID: "pair_1", OwnerID: "own_1", ProposedPeerID: "peer_1", State: domain.PairingInvited}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	const n = 50
	var wg sync.WaitGroup
	var mu sync.Mutex
	successes, conflicts := 0, 0
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			err := st.Pairings().RecordApproval(ctx, domain.PairingApproval{
				ID:         domain.NewID(domain.PrefixApproval),
				PairingID:  "pair_1",
				ActorSide:  domain.ActorOwnerB,
				ApprovedAt: time.Now(),
			})
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				successes++
			case errors.Is(err, domain.ErrConflict):
				conflicts++
			default:
				t.Errorf("unexpected error: %v", err)
			}
		}(i)
	}
	wg.Wait()

	if successes != 1 {
		t.Fatalf("successes = %d, want exactly 1", successes)
	}
	if conflicts != n-1 {
		t.Fatalf("conflicts = %d, want %d", conflicts, n-1)
	}
}

// TestActivateIfBothApprovedConcurrentOnlyOneWins proves the activation
// choke point is also safe under concurrency: of many simultaneous callers
// racing to activate the same fully-approved pairing, exactly one must
// transition it to active (and the peer to PeerActive); the rest must observe
// ErrConflict, never a double-activation.
func TestActivateIfBothApprovedConcurrentOnlyOneWins(t *testing.T) {
	st := New()
	seedApprovedPairing(t, st, "pair_1", "peer_1", time.Now().Add(time.Hour))
	ctx := context.Background()

	const n = 50
	var wg sync.WaitGroup
	var mu sync.Mutex
	successes, conflicts := 0, 0
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := st.Pairings().ActivateIfBothApproved(ctx, "pair_1", time.Now())
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				successes++
			case errors.Is(err, domain.ErrConflict):
				conflicts++
			default:
				t.Errorf("unexpected error: %v", err)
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
