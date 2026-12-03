//go:build integration

package postgres

// Smoke/parity-level integration tests against a real PostgreSQL instance.
// These are NOT part of the default `go test ./...` suite (gated behind the
// `integration` build tag, mirroring the `contractgen` tag convention used by
// internal/enrollment/contractgen_test.go) because CI/dev environments here
// have no guaranteed reachable database. At runtime they additionally skip
// cleanly (not fail) unless TEST_DATABASE_URL or DATABASE_URL is set to a
// reachable Postgres DSN, since "no database available" is the expected
// normal case for this repo.
//
// This file intentionally covers only a representative slice of the ~1070
// lines in postgres.go (PeerRepo end-to-end, plus the Message/Delivery outbox
// path) to prove the real SQL round-trips correctly: types, NULL handling for
// pointer fields (e.g. Peer.Description), and ErrNotFound parity with
// internal/storage/inmem. Exhaustive per-repo coverage is inmem's job.
//
// Run with:
//
//	TEST_DATABASE_URL="postgres://user:pass@localhost:5432/hub_test?sslmode=disable" \
//	  go test -tags integration ./internal/storage/postgres/... -v

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// testDSN returns the DSN to use for integration tests, preferring
// TEST_DATABASE_URL (a dedicated test database) over DATABASE_URL (the
// production config field; see internal/config/config.go's DatabaseURL /
// DATABASE_URL env binding). It returns "" if neither is set.
func testDSN() string {
	if v := os.Getenv("TEST_DATABASE_URL"); v != "" {
		return v
	}
	return os.Getenv("DATABASE_URL")
}

// openTestStore skips the calling test cleanly when no DSN is configured;
// otherwise it connects, applies every embedded migration (idempotent, see
// migrate.go), and returns a ready Store along with a cleanup func.
func openTestStore(t *testing.T) *Store {
	t.Helper()
	dsn := testDSN()
	if dsn == "" {
		t.Skip("skipping postgres integration test: set TEST_DATABASE_URL (or DATABASE_URL) " +
			"to a reachable Postgres DSN to run it, e.g. " +
			`TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/hub_test?sslmode=disable" ` +
			"go test -tags integration ./internal/storage/postgres/... -v")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		t.Skipf("skipping postgres integration test: configured DSN is not reachable: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		pool.Close()
		t.Fatalf("Migrate: %v", err)
	}

	t.Cleanup(pool.Close)
	return NewWithPool(pool)
}

// mustCreateOwner inserts a minimal owner row and registers a deferred delete
// so the shared test database is left clean regardless of which assertion
// below fails or passes. Rows are cascaded by FK where the schema defines it,
// but the owner itself is cleaned explicitly since test IDs are unique per
// run (domain.NewID) and never collide with other concurrent test runs.
func mustCreateOwner(t *testing.T, ctx context.Context, store *Store) domain.Owner {
	t.Helper()
	o := domain.Owner{
		ID:        domain.NewID(domain.PrefixOwner),
		Name:      "integration-test-owner",
		Status:    domain.OwnerActive,
		CreatedAt: time.Now().UTC(),
	}
	created, err := store.Owners().CreateOwner(ctx, o)
	if err != nil {
		t.Fatalf("CreateOwner: %v", err)
	}
	t.Cleanup(func() {
		cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := store.q.Exec(cctx, `DELETE FROM owners WHERE id=$1`, created.ID); err != nil {
			t.Logf("cleanup owner %s: %v", created.ID, err)
		}
	})
	return created
}

func TestPeerRepo_CreateGetUpdateRevoke(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()

	owner := mustCreateOwner(t, ctx, store)

	desc := "paham database"
	peer := domain.Peer{
		ID:          domain.NewID(domain.PrefixPeer),
		OwnerID:     owner.ID,
		Label:       "integration-test-peer",
		PublicKey:   []byte{1, 2, 3, 4, 5, 6, 7, 8},
		Status:      domain.PeerPendingB,
		Description: &desc,
		CreatedAt:   time.Now().UTC(),
	}
	t.Cleanup(func() {
		cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := store.q.Exec(cctx, `DELETE FROM peers WHERE id=$1`, peer.ID); err != nil {
			t.Logf("cleanup peer %s: %v", peer.ID, err)
		}
	})

	created, err := store.Peers().CreatePeer(ctx, peer)
	if err != nil {
		t.Fatalf("CreatePeer: %v", err)
	}
	if created.Status != domain.PeerPendingB {
		t.Fatalf("CreatePeer status = %q, want %q", created.Status, domain.PeerPendingB)
	}
	if created.Description == nil || *created.Description != desc {
		t.Fatalf("CreatePeer description round-trip = %v, want %q", created.Description, desc)
	}
	if created.RevokedAt != nil {
		t.Fatalf("CreatePeer revokedAt = %v, want nil", created.RevokedAt)
	}

	got, err := store.Peers().GetPeer(ctx, peer.ID)
	if err != nil {
		t.Fatalf("GetPeer: %v", err)
	}
	if got.ID != peer.ID || got.OwnerID != owner.ID {
		t.Fatalf("GetPeer mismatch: got %+v", got)
	}
	if string(got.PublicKey) != string(peer.PublicKey) {
		t.Fatalf("GetPeer public key mismatch: got %v want %v", got.PublicKey, peer.PublicKey)
	}

	// NULL handling: clearing the pointer field must round-trip to nil, not an
	// empty string.
	if err := store.Peers().UpdatePeerDescription(ctx, peer.ID, nil); err != nil {
		t.Fatalf("UpdatePeerDescription(nil): %v", err)
	}
	got, err = store.Peers().GetPeer(ctx, peer.ID)
	if err != nil {
		t.Fatalf("GetPeer after clear: %v", err)
	}
	if got.Description != nil {
		t.Fatalf("Description after clear = %v, want nil", got.Description)
	}

	// display name + tags round-trip (NULL <-> nil).
	name := "Kantor Jakarta"
	if err := store.Peers().UpdatePeerDisplayName(ctx, peer.ID, &name); err != nil {
		t.Fatalf("UpdatePeerDisplayName: %v", err)
	}
	if err := store.Peers().UpdatePeerTags(ctx, peer.ID, []string{"finance", "region:id"}); err != nil {
		t.Fatalf("UpdatePeerTags: %v", err)
	}
	got, err = store.Peers().GetPeer(ctx, peer.ID)
	if err != nil || got.DisplayName == nil || *got.DisplayName != name || len(got.Tags) != 2 || got.Tags[1] != "region:id" {
		t.Fatalf("profile round trip: %v %+v", err, got)
	}
	if err := store.Peers().UpdatePeerTags(ctx, peer.ID, nil); err != nil {
		t.Fatalf("clear tags: %v", err)
	}
	got, _ = store.Peers().GetPeer(ctx, peer.ID)
	if len(got.Tags) != 0 {
		t.Fatalf("tags after clear = %v", got.Tags)
	}

	if err := store.Peers().UpdatePeerStatus(ctx, peer.ID, domain.PeerActive); err != nil {
		t.Fatalf("UpdatePeerStatus: %v", err)
	}
	got, err = store.Peers().GetPeer(ctx, peer.ID)
	if err != nil {
		t.Fatalf("GetPeer after status update: %v", err)
	}
	if got.Status != domain.PeerActive {
		t.Fatalf("status after update = %q, want %q", got.Status, domain.PeerActive)
	}

	now := time.Now().UTC()
	if err := store.Peers().RevokePeer(ctx, peer.ID, now); err != nil {
		t.Fatalf("RevokePeer: %v", err)
	}
	got, err = store.Peers().GetPeer(ctx, peer.ID)
	if err != nil {
		t.Fatalf("GetPeer after revoke: %v", err)
	}
	if got.Status != domain.PeerRevoked {
		t.Fatalf("status after revoke = %q, want %q", got.Status, domain.PeerRevoked)
	}
	if got.RevokedAt == nil {
		t.Fatalf("revokedAt after revoke = nil, want set")
	}

	// Parity with internal/storage/inmem: an operation against a non-existent
	// id must fail with the same domain sentinel, not a raw driver error.
	if err := store.Peers().UpdatePeerStatus(ctx, domain.NewID(domain.PrefixPeer), domain.PeerActive); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("UpdatePeerStatus(missing) err = %v, want wrapping domain.ErrNotFound", err)
	}
	if _, err := store.Peers().GetPeer(ctx, domain.NewID(domain.PrefixPeer)); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("GetPeer(missing) err = %v, want wrapping domain.ErrNotFound", err)
	}
}

func TestPeerRepo_ListPeersByOwnerFiltersByStatus(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()

	owner := mustCreateOwner(t, ctx, store)

	mkPeer := func(status domain.PeerStatus) domain.Peer {
		p := domain.Peer{
			ID:        domain.NewID(domain.PrefixPeer),
			OwnerID:   owner.ID,
			Label:     "list-test-" + string(status),
			PublicKey: []byte{9, 9, 9},
			Status:    status,
			CreatedAt: time.Now().UTC(),
		}
		t.Cleanup(func() {
			cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if _, err := store.q.Exec(cctx, `DELETE FROM peers WHERE id=$1`, p.ID); err != nil {
				t.Logf("cleanup peer %s: %v", p.ID, err)
			}
		})
		created, err := store.Peers().CreatePeer(ctx, p)
		if err != nil {
			t.Fatalf("CreatePeer(%s): %v", status, err)
		}
		return created
	}

	active := mkPeer(domain.PeerActive)
	_ = mkPeer(domain.PeerRevoked)

	all, err := store.Peers().ListPeersByOwner(ctx, owner.ID)
	if err != nil {
		t.Fatalf("ListPeersByOwner(all): %v", err)
	}
	if len(all) != 2 {
		t.Fatalf("ListPeersByOwner(all) len = %d, want 2", len(all))
	}

	activeOnly, err := store.Peers().ListPeersByOwner(ctx, owner.ID, domain.PeerActive)
	if err != nil {
		t.Fatalf("ListPeersByOwner(active): %v", err)
	}
	if len(activeOnly) != 1 || activeOnly[0].ID != active.ID {
		t.Fatalf("ListPeersByOwner(active) = %+v, want only %s", activeOnly, active.ID)
	}
}

// TestMessageDeliveryOutbox exercises the message idempotency + delivery
// outbox round trip end to end: insert a message twice with the same
// idempotency key (must return the same row, inserted=false the second
// time), enqueue a delivery for it, and drive it through claim -> ack.
func TestMessageDeliveryOutbox(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()

	owner := mustCreateOwner(t, ctx, store)

	peer := domain.Peer{
		ID:        domain.NewID(domain.PrefixPeer),
		OwnerID:   owner.ID,
		Label:     "outbox-test-peer",
		PublicKey: []byte{4, 5, 6},
		Status:    domain.PeerActive,
		CreatedAt: time.Now().UTC(),
	}
	t.Cleanup(func() {
		cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := store.q.Exec(cctx, `DELETE FROM peers WHERE id=$1`, peer.ID); err != nil {
			t.Logf("cleanup peer %s: %v", peer.ID, err)
		}
	})
	if _, err := store.Peers().CreatePeer(ctx, peer); err != nil {
		t.Fatalf("CreatePeer: %v", err)
	}

	conv := domain.Conversation{
		ID:              domain.NewID(domain.PrefixConversation),
		OwnerID:         owner.ID,
		PeerID:          peer.ID,
		RemoteContextID: "ctx-" + peer.ID,
		Status:          domain.ConversationActive,
		ExpiresAt:       time.Now().UTC().Add(time.Hour),
		LastActivityAt:  time.Now().UTC(),
		CreatedAt:       time.Now().UTC(),
	}
	t.Cleanup(func() {
		cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := store.q.Exec(cctx, `DELETE FROM conversations WHERE id=$1`, conv.ID); err != nil {
			t.Logf("cleanup conversation %s: %v", conv.ID, err)
		}
	})
	if _, err := store.Conversations().CreateConversation(ctx, conv); err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	turn := domain.Turn{
		ID:               domain.NewID(domain.PrefixTurn),
		ConversationID:   conv.ID,
		InitiatedByOwner: true,
		Status:           domain.TurnActive,
		CreatedAt:        time.Now().UTC(),
	}
	t.Cleanup(func() {
		cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := store.q.Exec(cctx, `DELETE FROM turns WHERE id=$1`, turn.ID); err != nil {
			t.Logf("cleanup turn %s: %v", turn.ID, err)
		}
	})
	if _, err := store.Turns().CreateTurn(ctx, turn); err != nil {
		t.Fatalf("CreateTurn: %v", err)
	}

	msg := domain.Message{
		ID:             domain.NewID(domain.PrefixMessage),
		ConversationID: conv.ID,
		TurnID:         turn.ID,
		Kind:           "text",
		BodyJSON:       []byte(`{"text":"hello"}`),
		IdempotencyKey: "idem-1",
		CreatedAt:      time.Now().UTC(),
	}
	t.Cleanup(func() {
		cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := store.q.Exec(cctx, `DELETE FROM messages WHERE id=$1`, msg.ID); err != nil {
			t.Logf("cleanup message %s: %v", msg.ID, err)
		}
	})

	stored, inserted, err := store.Messages().InsertMessageIdempotent(ctx, msg)
	if err != nil {
		t.Fatalf("InsertMessageIdempotent(first): %v", err)
	}
	if !inserted {
		t.Fatalf("InsertMessageIdempotent(first) inserted = false, want true")
	}
	if stored.ID != msg.ID {
		t.Fatalf("InsertMessageIdempotent(first) id = %s, want %s", stored.ID, msg.ID)
	}

	// Same (conversation, idempotency key): must return the existing row and
	// report inserted=false, not a conflict error.
	dup := msg
	dup.ID = domain.NewID(domain.PrefixMessage) // a different id must still collide on the (conv, key) unique index
	again, inserted, err := store.Messages().InsertMessageIdempotent(ctx, dup)
	if err != nil {
		t.Fatalf("InsertMessageIdempotent(dup): %v", err)
	}
	if inserted {
		t.Fatalf("InsertMessageIdempotent(dup) inserted = true, want false")
	}
	if again.ID != msg.ID {
		t.Fatalf("InsertMessageIdempotent(dup) returned id = %s, want original %s", again.ID, msg.ID)
	}

	delivery := domain.Delivery{
		ID:           domain.NewID(domain.PrefixDelivery),
		MessageID:    msg.ID,
		TargetPeerID: peer.ID,
		CreatedAt:    time.Now().UTC(),
	}
	t.Cleanup(func() {
		cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := store.q.Exec(cctx, `DELETE FROM deliveries WHERE id=$1`, delivery.ID); err != nil {
			t.Logf("cleanup delivery %s: %v", delivery.ID, err)
		}
	})

	enqueued, err := store.Deliveries().Enqueue(ctx, delivery)
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if enqueued.State != domain.DeliveryPending {
		t.Fatalf("Enqueue state = %q, want %q", enqueued.State, domain.DeliveryPending)
	}

	claimed, err := store.Deliveries().ClaimDue(ctx, time.Now().UTC().Add(time.Minute), 10)
	if err != nil {
		t.Fatalf("ClaimDue: %v", err)
	}
	var found bool
	for _, d := range claimed {
		if d.ID == delivery.ID {
			found = true
			if d.State != domain.DeliveryInFlight {
				t.Fatalf("claimed delivery state = %q, want %q", d.State, domain.DeliveryInFlight)
			}
		}
	}
	if !found {
		t.Fatalf("ClaimDue did not return enqueued delivery %s", delivery.ID)
	}

	ackAt := time.Now().UTC()
	if err := store.Deliveries().Ack(ctx, delivery.ID, ackAt); err != nil {
		t.Fatalf("Ack: %v", err)
	}
	got, err := store.Deliveries().GetDelivery(ctx, delivery.ID)
	if err != nil {
		t.Fatalf("GetDelivery: %v", err)
	}
	if got.State != domain.DeliveryAcked {
		t.Fatalf("state after Ack = %q, want %q", got.State, domain.DeliveryAcked)
	}
	if got.AckedAt == nil {
		t.Fatalf("AckedAt after Ack = nil, want set")
	}
}

func TestStore_PingAndWithTx(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()

	if err := store.Ping(ctx); err != nil {
		t.Fatalf("Ping: %v", err)
	}

	owner := domain.Owner{
		ID:        domain.NewID(domain.PrefixOwner),
		Name:      "withtx-test-owner",
		Status:    domain.OwnerActive,
		CreatedAt: time.Now().UTC(),
	}
	t.Cleanup(func() {
		cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := store.q.Exec(cctx, `DELETE FROM owners WHERE id=$1`, owner.ID); err != nil {
			t.Logf("cleanup owner %s: %v", owner.ID, err)
		}
	})

	// A failing WithTx must roll back: the owner must not exist afterwards.
	wantErr := errors.New("boom")
	err := store.WithTx(ctx, func(ctx context.Context, tx domain.Store) error {
		if _, err := tx.Owners().CreateOwner(ctx, owner); err != nil {
			return err
		}
		return wantErr
	})
	if !errors.Is(err, wantErr) {
		t.Fatalf("WithTx err = %v, want %v", err, wantErr)
	}
	if _, err := store.Owners().GetOwner(ctx, owner.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("GetOwner after rolled-back WithTx err = %v, want domain.ErrNotFound", err)
	}

	// A successful WithTx must commit.
	if err := store.WithTx(ctx, func(ctx context.Context, tx domain.Store) error {
		_, err := tx.Owners().CreateOwner(ctx, owner)
		return err
	}); err != nil {
		t.Fatalf("WithTx(commit): %v", err)
	}
	if _, err := store.Owners().GetOwner(ctx, owner.ID); err != nil {
		t.Fatalf("GetOwner after committed WithTx: %v", err)
	}
}
