package inmem

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

var t0 = time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)

func TestListConversationsPaginatesWithoutSkipOrRepeat(t *testing.T) {
	s := New()
	ctx := context.Background()
	// Five rows share one timestamp: the id tiebreaker must keep pages exact.
	for i := 0; i < 5; i++ {
		_, err := s.CreateConversation(ctx, domain.Conversation{
			ID: fmt.Sprintf("c%d", i), OwnerID: "o1", PeerID: "p1", RemoteContextID: fmt.Sprintf("x%d", i),
			Status: domain.ConversationActive, CreatedAt: t0, LastActivityAt: t0,
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	// Different owner: must never appear.
	if _, err := s.CreateConversation(ctx, domain.Conversation{ID: "z", OwnerID: "o2", PeerID: "p1", RemoteContextID: "zz", CreatedAt: t0}); err != nil {
		t.Fatal(err)
	}

	seen := map[string]bool{}
	var cur *domain.Cursor
	for pages := 0; pages < 10; pages++ {
		rows, err := s.ListConversationsByOwner(ctx, "o1", domain.ConversationFilter{Page: domain.Page{Limit: 2, Before: cur}})
		if err != nil {
			t.Fatal(err)
		}
		if len(rows) == 0 {
			break
		}
		for _, r := range rows {
			if seen[r.ID] {
				t.Fatalf("repeated %s", r.ID)
			}
			seen[r.ID] = true
		}
		last := rows[len(rows)-1]
		cur = &domain.Cursor{At: last.CreatedAt, ID: last.ID}
	}
	if len(seen) != 5 || seen["z"] {
		t.Fatalf("seen %v", seen)
	}
}

func TestListDeliveriesScopedToOwnerViaPeer(t *testing.T) {
	s := New()
	ctx := context.Background()
	_, _ = s.CreatePeer(ctx, domain.Peer{ID: "p1", OwnerID: "o1", CreatedAt: t0})
	_, _ = s.CreatePeer(ctx, domain.Peer{ID: "p2", OwnerID: "o2", CreatedAt: t0})
	_, _ = s.Enqueue(ctx, domain.Delivery{ID: "d1", TargetPeerID: "p1", State: domain.DeliveryPending, CreatedAt: t0})
	_, _ = s.Enqueue(ctx, domain.Delivery{ID: "d2", TargetPeerID: "p1", State: domain.DeliveryFailed, Quarantined: true, CreatedAt: t0.Add(time.Second)})
	_, _ = s.Enqueue(ctx, domain.Delivery{ID: "d3", TargetPeerID: "p2", State: domain.DeliveryPending, CreatedAt: t0})

	all, _ := s.ListDeliveriesByOwner(ctx, "o1", domain.DeliveryFilter{})
	if len(all) != 2 || all[0].ID != "d2" {
		t.Fatalf("scope/order wrong: %+v", all)
	}
	q, _ := s.ListDeliveriesByOwner(ctx, "o1", domain.DeliveryFilter{QuarantinedOnly: true})
	if len(q) != 1 || q[0].ID != "d2" {
		t.Fatalf("quarantine filter: %+v", q)
	}
	st, _ := s.ListDeliveriesByOwner(ctx, "o1", domain.DeliveryFilter{State: domain.DeliveryPending})
	if len(st) != 1 || st[0].ID != "d1" {
		t.Fatalf("state filter: %+v", st)
	}
}

func TestAuditListFiltersAndWindow(t *testing.T) {
	s := New()
	ctx := context.Background()
	for i, a := range []string{"peer.revoke", "invite.mint", "peer.revoke"} {
		_ = s.Append(ctx, domain.AuditEvent{ID: fmt.Sprintf("a%d", i), ActorID: "o1", Action: a, HappenedAt: t0.Add(time.Duration(i) * time.Hour)})
	}
	rows, _ := s.List(ctx, domain.AuditFilter{Action: "peer.revoke"})
	if len(rows) != 2 || rows[0].ID != "a2" {
		t.Fatalf("action filter: %+v", rows)
	}
	since, until := t0.Add(time.Hour), t0.Add(2*time.Hour)
	rows, _ = s.List(ctx, domain.AuditFilter{Since: &since, Until: &until})
	if len(rows) != 1 || rows[0].ID != "a1" {
		t.Fatalf("window (since inclusive, until exclusive): %+v", rows)
	}
}

func TestCountConversationsByPeer(t *testing.T) {
	s := New()
	ctx := context.Background()
	_, _ = s.CreateConversation(ctx, domain.Conversation{ID: "c1", OwnerID: "o1", PeerID: "p1", RemoteContextID: "a", Status: domain.ConversationActive, CreatedAt: t0, LastActivityAt: t0})
	_, _ = s.CreateConversation(ctx, domain.Conversation{ID: "c2", OwnerID: "o1", PeerID: "p1", RemoteContextID: "b", Status: domain.ConversationClosed, CreatedAt: t0, LastActivityAt: t0.Add(time.Hour)})
	c, err := s.CountConversationsByPeer(ctx, "o1", "p1")
	if err != nil || c.Total != 2 || c.ByStatus[domain.ConversationClosed] != 1 || !c.LastActivityAt.Equal(t0.Add(time.Hour)) {
		t.Fatalf("%+v %v", c, err)
	}
}

func TestAuditListPeerIDMatchesActorOrTarget(t *testing.T) {
	s := New()
	ctx := context.Background()
	p1, p2 := "peer_1", "peer_2"
	_ = s.Append(ctx, domain.AuditEvent{ID: "a0", ActorID: "o1", Action: "peer.revoke", TargetID: &p1, HappenedAt: t0})
	_ = s.Append(ctx, domain.AuditEvent{ID: "a1", ActorID: "peer_1", Action: "peer.auth", HappenedAt: t0.Add(time.Hour)})
	_ = s.Append(ctx, domain.AuditEvent{ID: "a2", ActorID: "o1", Action: "peer.revoke", TargetID: &p2, HappenedAt: t0.Add(2 * time.Hour)})
	rows, _ := s.List(ctx, domain.AuditFilter{PeerID: "peer_1"})
	if len(rows) != 2 || rows[0].ID != "a1" || rows[1].ID != "a0" {
		t.Fatalf("peer filter: %+v", rows)
	}
}
