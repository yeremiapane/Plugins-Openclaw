//go:build integration

package postgres

import (
	"context"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestBindingsCRUDAndPurgeCascade(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()
	owner := mustCreateOwner(t, ctx, store)
	now := time.Now().UTC()
	peer, err := store.Peers().CreatePeer(ctx, domain.Peer{
		ID: domain.NewID(domain.PrefixPeer), OwnerID: owner.ID, Label: "bind-test",
		PublicKey: []byte{9}, Status: domain.PeerRevoked, CreatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM peers WHERE id=$1`, peer.ID) })

	b := domain.Binding{ID: domain.NewID(domain.PrefixBinding), OwnerID: owner.ID, AgentID: "mira", PeerID: peer.ID, CreatedAt: now}
	for i := 0; i < 2; i++ { // idempotent
		if err := store.PutBinding(ctx, b); err != nil {
			t.Fatalf("put %d: %v", i, err)
		}
	}
	list, err := store.ListBindings(ctx, owner.ID)
	if err != nil || len(list) != 1 {
		t.Fatalf("list = %v, %v", list, err)
	}
	if ok, _ := store.HasBinding(ctx, owner.ID, "mira", peer.ID); !ok {
		t.Fatal("HasBinding false")
	}
	if ok, _ := store.HasBinding(ctx, owner.ID, "other", peer.ID); ok {
		t.Fatal("HasBinding true for unbound agent")
	}
	if err := store.Peers().PurgeRevokedPeer(ctx, peer.ID); err != nil {
		t.Fatalf("purge: %v", err)
	}
	if list, _ := store.ListBindings(ctx, owner.ID); len(list) != 0 {
		t.Fatalf("bindings survived purge: %v", list)
	}
	if removed, _ := store.DeleteBinding(ctx, owner.ID, "mira", peer.ID); removed {
		t.Fatal("delete after cascade reported removal")
	}
}
