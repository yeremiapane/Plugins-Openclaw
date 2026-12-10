//go:build integration

package postgres

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// Exercises the admin listing SQL against a real PostgreSQL: owner scoping,
// keyset pagination across identical timestamps, filters and the join-based
// delivery scoping.
func TestAdminListingQueries(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()
	owner := mustCreateOwner(t, ctx, store)
	other := mustCreateOwner(t, ctx, store)
	ts := time.Now().UTC().Truncate(time.Microsecond)

	mkPeer := func(o domain.Owner) domain.Peer {
		p, err := store.Peers().CreatePeer(ctx, domain.Peer{
			ID: domain.NewID(domain.PrefixPeer), OwnerID: o.ID, Label: "l", PublicKey: []byte{1},
			Status: domain.PeerActive, CreatedAt: ts,
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM peers WHERE id=$1`, p.ID) })
		return p
	}
	peer, otherPeer := mkPeer(owner), mkPeer(other)

	var convIDs []string
	for i := 0; i < 5; i++ { // identical created_at: id must break ties
		c, err := store.Conversations().CreateConversation(ctx, domain.Conversation{
			ID: domain.NewID(domain.PrefixConversation), OwnerID: owner.ID, PeerID: peer.ID,
			RemoteContextID: fmt.Sprintf("ctx-%s-%d", peer.ID, i), Status: domain.ConversationActive,
			ExpiresAt: ts.Add(time.Hour), LastActivityAt: ts, CreatedAt: ts,
		})
		if err != nil {
			t.Fatal(err)
		}
		convIDs = append(convIDs, c.ID)
		t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM conversations WHERE id=$1`, c.ID) })
	}
	oc, err := store.Conversations().CreateConversation(ctx, domain.Conversation{
		ID: domain.NewID(domain.PrefixConversation), OwnerID: other.ID, PeerID: otherPeer.ID,
		RemoteContextID: "ctx-other-" + otherPeer.ID, Status: domain.ConversationActive,
		ExpiresAt: ts.Add(time.Hour), LastActivityAt: ts, CreatedAt: ts,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM conversations WHERE id=$1`, oc.ID) })

	// Pagination: 5 rows, pages of 2, no repeats, no foreign rows.
	seen := map[string]bool{}
	var cur *domain.Cursor
	for i := 0; i < 6; i++ {
		rows, err := store.Conversations().ListConversationsByOwner(ctx, owner.ID,
			domain.ConversationFilter{Page: domain.Page{Limit: 2, Before: cur}})
		if err != nil {
			t.Fatalf("list: %v", err)
		}
		if len(rows) == 0 {
			break
		}
		for _, r := range rows {
			if seen[r.ID] || r.OwnerID != owner.ID {
				t.Fatalf("repeat or foreign row %s", r.ID)
			}
			seen[r.ID] = true
		}
		last := rows[len(rows)-1]
		cur = &domain.Cursor{At: last.CreatedAt, ID: last.ID}
	}
	if len(seen) != 5 {
		t.Fatalf("paged %d rows, want 5", len(seen))
	}
	byStatus, err := store.Conversations().ListConversationsByOwner(ctx, owner.ID,
		domain.ConversationFilter{Status: domain.ConversationClosed})
	if err != nil || len(byStatus) != 0 {
		t.Fatalf("status filter: %v %d", err, len(byStatus))
	}

	counts, err := store.Conversations().CountConversationsByPeer(ctx, owner.ID, peer.ID)
	if err != nil || counts.Total != 5 || counts.ByStatus[domain.ConversationActive] != 5 || counts.LastActivityAt == nil {
		t.Fatalf("counts: %+v %v", counts, err)
	}

	// Invites.
	inv, err := store.Invites().MintInvite(ctx, domain.Invite{
		ID: domain.NewID(domain.PrefixInvite), OwnerID: owner.ID, Label: "i", Scope: "pair.readonly",
		TokenHash: []byte("th-" + owner.ID), NonceHash: []byte("nh-" + owner.ID),
		ExpiresAt: ts.Add(time.Hour), CreatedAt: ts,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM invites WHERE id=$1`, inv.ID) })
	invs, err := store.Invites().ListInvitesByOwner(ctx, owner.ID, domain.Page{})
	if err != nil || len(invs) != 1 || invs[0].ID != inv.ID {
		t.Fatalf("invites: %v %+v", err, invs)
	}

	// Audit with window filter.
	aid := domain.NewID("aud")
	if err := store.Audit().Append(ctx, domain.AuditEvent{ID: aid, ActorID: owner.ID, Action: "test.list", Decision: "allow", HappenedAt: ts}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM audit_events WHERE id=$1`, aid) })
	until := ts
	ev, err := store.Audit().List(ctx, domain.AuditFilter{ActorID: owner.ID, Action: "test.list", Until: &until})
	if err != nil || len(ev) != 0 {
		t.Fatalf("until must be exclusive: %v %d", err, len(ev))
	}
	since := ts
	ev, err = store.Audit().List(ctx, domain.AuditFilter{ActorID: owner.ID, Action: "test.list", Since: &since})
	if err != nil || len(ev) != 1 || ev[0].ID != aid {
		t.Fatalf("since must be inclusive: %v %+v", err, ev)
	}

	// peer_id filter matches the peer as actor OR target.
	pid := "peer_filter_x"
	aid2 := domain.NewID("aud")
	if err := store.Audit().Append(ctx, domain.AuditEvent{ID: aid2, ActorID: owner.ID, Action: "test.peerfilter", TargetID: &pid, Decision: "allow", HappenedAt: ts}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM audit_events WHERE id=$1`, aid2) })
	ev, err = store.Audit().List(ctx, domain.AuditFilter{PeerID: pid})
	if err != nil || len(ev) != 1 || ev[0].ID != aid2 {
		t.Fatalf("peer filter: %v %+v", err, ev)
	}

	// Deliveries are scoped through the target peer's owner.
	mkDelivery := func(p domain.Peer, c string) string {
		turn, err := store.Turns().CreateTurn(ctx, domain.Turn{ID: domain.NewID(domain.PrefixTurn), ConversationID: c, InitiatedByOwner: true, Status: domain.TurnActive, CreatedAt: ts})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM turns WHERE id=$1`, turn.ID) })
		m, _, err := store.Messages().InsertMessageIdempotent(ctx, domain.Message{
			ID: domain.NewID(domain.PrefixMessage), ConversationID: c, TurnID: turn.ID, Kind: "text",
			BodyJSON: []byte(`{"text":"x"}`), IdempotencyKey: "k-" + turn.ID, CreatedAt: ts,
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM messages WHERE id=$1`, m.ID) })
		d, err := store.Deliveries().Enqueue(ctx, domain.Delivery{ID: domain.NewID(domain.PrefixDelivery), MessageID: m.ID, TargetPeerID: p.ID, CreatedAt: ts})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM deliveries WHERE id=$1`, d.ID) })
		return d.ID
	}
	mine := mkDelivery(peer, convIDs[0])
	theirs := mkDelivery(otherPeer, oc.ID)
	ds, err := store.Deliveries().ListDeliveriesByOwner(ctx, owner.ID, domain.DeliveryFilter{})
	if err != nil || len(ds) != 1 || ds[0].ID != mine || ds[0].ID == theirs {
		t.Fatalf("delivery scoping: %v %+v", err, ds)
	}
	q, err := store.Deliveries().ListDeliveriesByOwner(ctx, owner.ID, domain.DeliveryFilter{QuarantinedOnly: true})
	if err != nil || len(q) != 0 {
		t.Fatalf("quarantine filter: %v %d", err, len(q))
	}
}
