package inmem

import (
	"context"
	"errors"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// NOTE: internal/conversation/service_test.go seeds a stored Attachment row
// directly via CreateAttachment to prove ownership checks on the conversation
// side, but it never exercises MarkStored, ListExpiredAttachments or
// DeleteAttachment. Those, plus GetAttachment's not-found path and
// CreateAttachment's conflict path, are covered here directly.

func TestCreateAttachmentDuplicateConflict(t *testing.T) {
	st := New()
	ctx := context.Background()
	a := domain.Attachment{ID: "att_1", OwnerID: "own_1", PeerID: "peer_1", ConversationID: "conv_1", Status: domain.AttachmentPendingUpload}
	if _, err := st.Attachments().CreateAttachment(ctx, a); err != nil {
		t.Fatalf("first create: %v", err)
	}
	if _, err := st.Attachments().CreateAttachment(ctx, a); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("second create err = %v, want conflict", err)
	}
}

func TestGetAttachmentNotFound(t *testing.T) {
	st := New()
	if _, err := st.Attachments().GetAttachment(context.Background(), "att_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

// TestMarkStoredTransitionsPendingToStored proves the ADR-009 crash-safety
// ordering contract: MarkStored is the only path that records the verified
// digest/size, extends expires_at, and flips status to Stored.
func TestMarkStoredTransitionsPendingToStored(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	sha := []byte{0xde, 0xad, 0xbe, 0xef}

	if _, err := st.Attachments().MarkStored(ctx, "att_missing", sha, 10, now); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}

	if _, err := st.Attachments().CreateAttachment(ctx, domain.Attachment{
		ID: "att_1", OwnerID: "own_1", PeerID: "peer_1", ConversationID: "conv_1",
		Status: domain.AttachmentPendingUpload, ExpiresAt: now.Add(time.Minute), // short pending-upload window
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	finalExpiry := now.Add(72 * time.Hour)
	got, err := st.Attachments().MarkStored(ctx, "att_1", sha, 1024, finalExpiry)
	if err != nil {
		t.Fatalf("mark stored: %v", err)
	}
	if got.Status != domain.AttachmentStored {
		t.Fatalf("Status = %s, want stored", got.Status)
	}
	if string(got.SHA256) != string(sha) {
		t.Fatalf("SHA256 = %x, want %x", got.SHA256, sha)
	}
	if got.SizeBytes != 1024 {
		t.Fatalf("SizeBytes = %d, want 1024", got.SizeBytes)
	}
	if !got.ExpiresAt.Equal(finalExpiry) {
		t.Fatalf("ExpiresAt = %v, want %v (extended to full TTL)", got.ExpiresAt, finalExpiry)
	}

	stored, err := st.Attachments().GetAttachment(ctx, "att_1")
	if err != nil || stored.Status != domain.AttachmentStored {
		t.Fatalf("stored row = %+v err=%v, want status=stored persisted", stored, err)
	}
}

// TestListExpiredAttachmentsSweepsAnyStatus proves ListExpiredAttachments
// sweeps BOTH still-pending and already-stored rows once past expires_at (the
// doc explicitly calls this out as distinct from the pending-only orphan
// case), excludes not-yet-expired rows, and respects limit.
func TestListExpiredAttachmentsSweepsAnyStatus(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()

	seed := []domain.Attachment{
		{ID: "att_expired_pending", Status: domain.AttachmentPendingUpload, ExpiresAt: now.Add(-time.Hour)},
		{ID: "att_expired_stored", Status: domain.AttachmentStored, ExpiresAt: now.Add(-time.Hour)},
		{ID: "att_not_expired", Status: domain.AttachmentStored, ExpiresAt: now.Add(time.Hour)},
	}
	for _, a := range seed {
		if _, err := st.Attachments().CreateAttachment(ctx, a); err != nil {
			t.Fatalf("seed %s: %v", a.ID, err)
		}
	}

	expired, err := st.Attachments().ListExpiredAttachments(ctx, now, 0)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	gotIDs := make([]string, len(expired))
	for i, a := range expired {
		gotIDs[i] = a.ID
	}
	sort.Strings(gotIDs)
	if len(gotIDs) != 2 || gotIDs[0] != "att_expired_pending" || gotIDs[1] != "att_expired_stored" {
		t.Fatalf("expired = %v, want [att_expired_pending att_expired_stored]", gotIDs)
	}

	limited, err := st.Attachments().ListExpiredAttachments(ctx, now, 1)
	if err != nil {
		t.Fatalf("list limited: %v", err)
	}
	if len(limited) != 1 {
		t.Fatalf("len(limited) = %d, want 1", len(limited))
	}
}

func TestDeleteAttachment(t *testing.T) {
	st := New()
	ctx := context.Background()
	if err := st.Attachments().DeleteAttachment(ctx, "att_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}
	if _, err := st.Attachments().CreateAttachment(ctx, domain.Attachment{ID: "att_1", Status: domain.AttachmentStored}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Attachments().DeleteAttachment(ctx, "att_1"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if _, err := st.Attachments().GetAttachment(ctx, "att_1"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("get after delete err = %v, want not found", err)
	}
	// Deleting an already-deleted row is not found, not a panic.
	if err := st.Attachments().DeleteAttachment(ctx, "att_1"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("double delete err = %v, want not found", err)
	}
}

// TestAttachmentRepoConcurrentCreateMarkStoredDelete runs the full
// CreateAttachment -> MarkStored -> DeleteAttachment lifecycle for many
// DISTINCT attachments concurrently, intended to be run with -race.
func TestAttachmentRepoConcurrentCreateMarkStoredDelete(t *testing.T) {
	st := New()
	ctx := context.Background()
	const n = 40

	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id := domain.NewID(domain.PrefixAttachment)
			if _, err := st.Attachments().CreateAttachment(ctx, domain.Attachment{
				ID: id, Status: domain.AttachmentPendingUpload, ExpiresAt: time.Now().Add(time.Minute),
			}); err != nil {
				t.Errorf("create: %v", err)
				return
			}
			if _, err := st.Attachments().MarkStored(ctx, id, []byte{1, 2, 3}, 3, time.Now().Add(time.Hour)); err != nil {
				t.Errorf("mark stored: %v", err)
				return
			}
			if err := st.Attachments().DeleteAttachment(ctx, id); err != nil {
				t.Errorf("delete: %v", err)
			}
		}()
	}
	wg.Wait()
}
