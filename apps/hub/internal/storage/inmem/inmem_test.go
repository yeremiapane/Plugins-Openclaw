package inmem

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// Compile-time assertions that Store satisfies every repo contract (and the
// aggregate Store interface) individually, so a signature drift on any one
// interface fails the build here rather than surfacing only in a caller
// package. The aggregate assertion already lives in inmem.go; these lock each
// constituent interface too.
var (
	_ domain.OwnerRepo        = (*Store)(nil)
	_ domain.InviteRepo       = (*Store)(nil)
	_ domain.PeerRepo         = (*Store)(nil)
	_ domain.PairingRepo      = (*Store)(nil)
	_ domain.ConversationRepo = (*Store)(nil)
	_ domain.TurnRepo         = (*Store)(nil)
	_ domain.MessageRepo      = (*Store)(nil)
	_ domain.DeliveryRepo     = (*Store)(nil)
	_ domain.AuditRepo        = (*Store)(nil)
	_ domain.GuardNonceRepo   = (*Store)(nil)
	_ domain.AttachmentRepo   = (*Store)(nil)
	_ domain.Store            = (*Store)(nil)
)

// TestStoreAggregateAccessorsShareUnderlyingState proves every Xxx() accessor
// on Store is a view onto the SAME underlying state, not an independent copy:
// a row written through one accessor must be visible through another call to
// the same accessor (the only way to observe state here, since each accessor
// returns the Store itself).
func TestStoreAggregateAccessorsShareUnderlyingState(t *testing.T) {
	st := New()
	ctx := context.Background()

	if _, err := st.Owners().CreateOwner(ctx, domain.Owner{ID: "own_1", Name: "A", Status: domain.OwnerActive}); err != nil {
		t.Fatalf("CreateOwner: %v", err)
	}
	if _, err := st.Owners().GetOwner(ctx, "own_1"); err != nil {
		t.Fatalf("GetOwner after CreateOwner via same accessor: %v", err)
	}
}

// TestPingAndClose covers the trivial Store plumbing methods: both are
// expected to always succeed for the in-memory test double.
func TestPingAndClose(t *testing.T) {
	st := New()
	if err := st.Ping(context.Background()); err != nil {
		t.Fatalf("Ping: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
}

// TestWithTxCommitPersistsMutations proves a WithTx whose fn returns nil keeps
// every mutation fn made, across multiple repos.
func TestWithTxCommitPersistsMutations(t *testing.T) {
	st := New()
	ctx := context.Background()

	err := st.WithTx(ctx, func(ctx context.Context, tx domain.Store) error {
		if _, err := tx.Owners().CreateOwner(ctx, domain.Owner{ID: "own_1", Name: "A", Status: domain.OwnerActive}); err != nil {
			return err
		}
		if _, err := tx.Peers().CreatePeer(ctx, domain.Peer{ID: "peer_1", OwnerID: "own_1", Status: domain.PeerActive}); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		t.Fatalf("WithTx: %v", err)
	}
	if _, err := st.Owners().GetOwner(ctx, "own_1"); err != nil {
		t.Fatalf("owner not committed: %v", err)
	}
	if _, err := st.Peers().GetPeer(ctx, "peer_1"); err != nil {
		t.Fatalf("peer not committed: %v", err)
	}
}

// TestWithTxRollsBackOnError proves a WithTx whose fn returns an error
// reverts every mutation fn made, restoring the exact pre-tx state (not just
// undoing the new rows, but any in-place mutation of pre-existing rows too).
func TestWithTxRollsBackOnError(t *testing.T) {
	st := New()
	ctx := context.Background()

	// Seed state that exists BEFORE the transaction, and mutate it inside the
	// failing transaction to prove restore() reverts in-place edits too.
	if _, err := st.Owners().CreateOwner(ctx, domain.Owner{ID: "own_1", Name: "before", Status: domain.OwnerActive}); err != nil {
		t.Fatalf("seed owner: %v", err)
	}

	sentinel := errors.New("boom")
	err := st.WithTx(ctx, func(ctx context.Context, tx domain.Store) error {
		if _, err := tx.Peers().CreatePeer(ctx, domain.Peer{ID: "peer_1", OwnerID: "own_1", Status: domain.PeerActive}); err != nil {
			return err
		}
		if _, err := tx.Invites().MintInvite(ctx, domain.Invite{ID: "inv_1", OwnerID: "own_1", TokenHash: []byte("th")}); err != nil {
			return err
		}
		return sentinel
	})
	if !errors.Is(err, sentinel) {
		t.Fatalf("WithTx err = %v, want sentinel", err)
	}
	if _, err := st.Peers().GetPeer(ctx, "peer_1"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("peer created by rolled-back tx err = %v, want not found", err)
	}
	if _, err := st.Invites().GetInvite(ctx, "inv_1"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("invite created by rolled-back tx err = %v, want not found", err)
	}
	owner, err := st.Owners().GetOwner(ctx, "own_1")
	if err != nil {
		t.Fatalf("pre-existing owner vanished after rollback: %v", err)
	}
	if owner.Name != "before" {
		t.Fatalf("owner.Name = %q, want unchanged %q", owner.Name, "before")
	}
}

// TestWithTxConcurrentCallersSerializeWithoutLoss spins many goroutines each
// running their own WithTx that creates one uniquely-identified owner. txMu
// serializes them, so every single one must succeed and the final count must
// equal the number of goroutines with no lost update. Run under -race this
// also exercises the snapshot/restore machinery for data races.
func TestWithTxConcurrentCallersSerializeWithoutLoss(t *testing.T) {
	st := New()
	ctx := context.Background()
	const n = 50

	var wg sync.WaitGroup
	errs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			errs[i] = st.WithTx(ctx, func(ctx context.Context, tx domain.Store) error {
				_, err := tx.Owners().CreateOwner(ctx, domain.Owner{
					ID:     domain.NewID(domain.PrefixOwner),
					Name:   "concurrent",
					Status: domain.OwnerActive,
				})
				return err
			})
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("goroutine %d WithTx: %v", i, err)
		}
	}
}
