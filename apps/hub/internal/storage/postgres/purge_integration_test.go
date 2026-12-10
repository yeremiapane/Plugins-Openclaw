//go:build integration

package postgres

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// TestPurgeRevokedPeer exercises the full delete order against real FKs: a
// peer with a conversation, turn, message, delivery and attachment is revoked,
// then purged. Everything goes, but the audit trail stays.
func TestPurgeRevokedPeer(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()
	owner := mustCreateOwner(t, ctx, store)
	now := time.Now().UTC()

	peer, err := store.Peers().CreatePeer(ctx, domain.Peer{
		ID: domain.NewID(domain.PrefixPeer), OwnerID: owner.ID, Label: "purge-test",
		PublicKey: []byte{1, 2, 3}, Status: domain.PeerActive, CreatedAt: now,
	})
	if err != nil {
		t.Fatalf("CreatePeer: %v", err)
	}
	t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM peers WHERE id=$1`, peer.ID) })

	if err := store.Peers().PurgeRevokedPeer(ctx, peer.ID); !errors.Is(err, domain.ErrInvalidState) {
		t.Fatalf("purge of an active peer = %v, want ErrInvalidState", err)
	}

	conv, err := store.Conversations().CreateConversation(ctx, domain.Conversation{
		ID: domain.NewID(domain.PrefixConversation), OwnerID: owner.ID, PeerID: peer.ID,
		RemoteContextID: "ctx-" + peer.ID, Status: domain.ConversationActive,
		ExpiresAt: now.Add(time.Hour), LastActivityAt: now, CreatedAt: now,
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM conversations WHERE id=$1`, conv.ID) })
	turn, err := store.Turns().CreateTurn(ctx, domain.Turn{
		ID: domain.NewID(domain.PrefixTurn), ConversationID: conv.ID,
		InitiatedByOwner: true, Status: domain.TurnActive, CreatedAt: now,
	})
	if err != nil {
		t.Fatalf("CreateTurn: %v", err)
	}
	msg, _, err := store.Messages().InsertMessageIdempotent(ctx, domain.Message{
		ID: domain.NewID(domain.PrefixMessage), ConversationID: conv.ID, TurnID: turn.ID,
		Kind: "text", BodyJSON: []byte(`{"text":"hi"}`), IdempotencyKey: "purge-1", CreatedAt: now,
	})
	if err != nil {
		t.Fatalf("InsertMessageIdempotent: %v", err)
	}
	if _, err := store.Deliveries().Enqueue(ctx, domain.Delivery{
		ID: domain.NewID("del"), MessageID: msg.ID, TargetPeerID: peer.ID,
		State: domain.DeliveryPending, CreatedAt: now,
	}); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	attID := domain.NewID("att")
	if _, err := store.Attachments().CreateAttachment(ctx, domain.Attachment{
		ID: attID, OwnerID: owner.ID, PeerID: peer.ID, ConversationID: conv.ID, MessageID: &msg.ID,
		Direction: domain.AttachmentOwnerToPeer, MimeType: "text/plain", Name: "a.txt", SizeBytes: 1,
		BlobKey: "k", Status: domain.AttachmentStored, ExpiresAt: now.Add(time.Hour), CreatedAt: now,
	}); err != nil {
		t.Fatalf("CreateAttachment: %v", err)
	}
	auditID := domain.NewID("aud")
	target := peer.ID
	if err := store.Audit().Append(ctx, domain.AuditEvent{
		ID: auditID, ActorID: owner.ID, Action: "peer_revoked", TargetID: &target,
		Decision: "allow", Metadata: []byte(`{}`), HappenedAt: now,
	}); err != nil {
		t.Fatalf("Audit.Append: %v", err)
	}
	t.Cleanup(func() { _, _ = store.q.Exec(context.Background(), `DELETE FROM audit_events WHERE id=$1`, auditID) })

	if err := store.Peers().RevokePeer(ctx, peer.ID, now); err != nil {
		t.Fatalf("RevokePeer: %v", err)
	}
	if err := store.Peers().PurgeRevokedPeer(ctx, peer.ID); err != nil {
		t.Fatalf("PurgeRevokedPeer: %v", err)
	}

	if _, err := store.Peers().GetPeer(ctx, peer.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("peer after purge = %v, want not found", err)
	}
	if _, err := store.Conversations().GetConversation(ctx, conv.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("conversation after purge = %v, want not found", err)
	}
	var n int
	if err := store.q.QueryRow(ctx, `SELECT count(*) FROM attachments WHERE id=$1`, attID).Scan(&n); err != nil || n != 0 {
		t.Fatalf("attachment rows after purge = %d err=%v", n, err)
	}
	if err := store.q.QueryRow(ctx, `SELECT count(*) FROM audit_events WHERE id=$1`, auditID).Scan(&n); err != nil || n != 1 {
		t.Fatalf("audit rows after purge = %d err=%v, want the trail kept", n, err)
	}
}
