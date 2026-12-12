//go:build integration

package postgres

import (
	"context"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestAgentDirectoryReplaceListAndPurge(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()
	owner := mustCreateOwner(t, ctx, store)
	peer, err := store.Peers().CreatePeer(ctx, domain.Peer{
		ID: domain.NewID(domain.PrefixPeer), OwnerID: owner.ID, Label: "dir-test",
		PublicKey: []byte{7}, Status: domain.PeerRevoked, CreatedAt: time.Now().UTC(),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM peers WHERE id=$1`, peer.ID) })
	t.Cleanup(func() {
		_, _ = store.q.Exec(context.Background(), `DELETE FROM owner_agents WHERE owner_id=$1`, owner.ID)
	})

	if err := store.ReplaceOwnerAgents(ctx, owner.ID, "openclaw", []domain.AgentInfo{{ID: "main", Name: "Utama", Runtime: "openclaw", Skills: []domain.SkillInfo{{Name: "web", Description: "search"}}}, {ID: "superuser", Runtime: "openclaw"}}); err != nil {
		t.Fatal(err)
	}
	if err := store.ReplaceOwnerAgents(ctx, owner.ID, "openclaw", []domain.AgentInfo{{ID: "main", Name: "Utama 2", Runtime: "openclaw"}}); err != nil {
		t.Fatal(err)
	}
	got, err := store.ListOwnerAgents(ctx, owner.ID)
	if err != nil || len(got) != 1 || got[0].Name != "Utama 2" {
		t.Fatalf("owner list = %v, %v", got, err)
	}
	if err := store.ReplaceOwnerAgents(ctx, owner.ID, "claude", []domain.AgentInfo{{ID: "claude-coder", Runtime: "claude", Skills: []domain.SkillInfo{{Name: "tdd", Description: "test first"}}}}); err != nil {
		t.Fatal(err)
	}
	got, err = store.ListOwnerAgents(ctx, owner.ID)
	if err != nil || len(got) != 2 || got[0].ID != "claude-coder" || len(got[0].Skills) != 1 || got[0].Skills[0].Name != "tdd" || got[1].Runtime != "openclaw" {
		t.Fatalf("runtime-scoped list = %+v, %v", got, err)
	}
	if err := store.ReplacePeerAgents(ctx, peer.ID, []domain.AgentInfo{{ID: "hermes", Name: "Hermes", Description: "umum"}}); err != nil {
		t.Fatal(err)
	}
	pm, err := store.ListPeerAgents(ctx, owner.ID)
	if err != nil || len(pm[peer.ID]) != 1 || pm[peer.ID][0].ID != "hermes" {
		t.Fatalf("peer map = %v, %v", pm, err)
	}
	if err := store.Peers().PurgeRevokedPeer(ctx, peer.ID); err != nil {
		t.Fatalf("purge: %v", err)
	}
	if pm, _ := store.ListPeerAgents(ctx, owner.ID); len(pm[peer.ID]) != 0 {
		t.Fatalf("peer agents survived purge: %v", pm)
	}
}
