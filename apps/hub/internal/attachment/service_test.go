package attachment

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
)

const (
	ownerID = "own_test"
	peerID  = "peerB"
)

// fakeBlobstore is an in-memory stand-in for blobstore.Blobstore so tests
// never touch disk. putErr/getErr let a test force a backend failure.
type fakeBlobstore struct {
	mu     sync.Mutex
	blobs  map[string][]byte
	putErr error
	getErr error
}

func newFakeBlobstore() *fakeBlobstore { return &fakeBlobstore{blobs: map[string][]byte{}} }

func (f *fakeBlobstore) Put(_ context.Context, key string, r io.Reader) error {
	if f.putErr != nil {
		return f.putErr
	}
	b, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.blobs[key] = b
	return nil
}

func (f *fakeBlobstore) Get(_ context.Context, key string) (io.ReadCloser, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.getErr != nil {
		return nil, f.getErr
	}
	b, ok := f.blobs[key]
	if !ok {
		return nil, fmt.Errorf("blob %s: %w", key, domain.ErrNotFound)
	}
	return io.NopCloser(bytes.NewReader(b)), nil
}

func (f *fakeBlobstore) Delete(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.blobs, key)
	return nil
}

func (f *fakeBlobstore) has(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.blobs[key]
	return ok
}

// wrappedStore lets a test override a single repo (Attachments) on top of a
// real inmem.Store, delegating everything else untouched.
type wrappedStore struct {
	domain.Store
	atts domain.AttachmentRepo
}

func (w *wrappedStore) Attachments() domain.AttachmentRepo { return w.atts }

// failOnceAttachmentRepo fails the next CreateAttachment call exactly once
// (simulating a transient durable-store failure after quota was reserved),
// then delegates normally.
type failOnceAttachmentRepo struct {
	domain.AttachmentRepo
	failNext bool
}

func (f *failOnceAttachmentRepo) CreateAttachment(ctx context.Context, a domain.Attachment) (domain.Attachment, error) {
	if f.failNext {
		f.failNext = false
		return domain.Attachment{}, errors.New("boom: simulated store failure")
	}
	return f.AttachmentRepo.CreateAttachment(ctx, a)
}

// expireGhostRepo injects one extra "ghost" row into ListExpiredAttachments
// results that was never actually created in the backing store, so deleting
// it fails with ErrNotFound -- simulating a row a concurrent sweep already
// removed between List and Delete.
type expireGhostRepo struct {
	domain.AttachmentRepo
	ghost domain.Attachment
}

func (g *expireGhostRepo) ListExpiredAttachments(ctx context.Context, now time.Time, limit int) ([]domain.Attachment, error) {
	base, err := g.AttachmentRepo.ListExpiredAttachments(ctx, now, limit)
	if err != nil {
		return nil, err
	}
	return append(base, g.ghost), nil
}

// testConfig returns generous attachment limits; individual tests override
// the fields they exercise.
func testConfig() config.Config {
	return config.Config{
		AttachmentMaxBytes:     1024,
		AttachmentTTL:          72 * time.Hour,
		AttachmentRequestTTL:   2 * time.Minute,
		PeerAttachmentDailyCap: 1000,
	}
}

// newFixture wires an inmem store, a manual clock, a fake blobstore and the
// service.
func newFixture(t *testing.T, cfg config.Config, opts ...Option) (*Service, *inmem.Store, *domain.ManualClock, *fakeBlobstore) {
	t.Helper()
	st := inmem.New()
	clk := domain.NewManualClock(time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC))
	blobs := newFakeBlobstore()
	svc, err := NewService(st, clk, blobs, cfg, opts...)
	if err != nil {
		t.Fatalf("new attachment service: %v", err)
	}
	return svc, st, clk, blobs
}

// seedConversation inserts a minimal ACTIVE conversation binding ownerID and
// peerID, which BeginUpload requires to exist and match.
func seedConversation(t *testing.T, st *inmem.Store, id, ownerID, peerID string) domain.Conversation {
	t.Helper()
	conv, err := st.Conversations().CreateConversation(context.Background(), domain.Conversation{
		ID:              id,
		OwnerID:         ownerID,
		PeerID:          peerID,
		RemoteContextID: id + "_ctx",
		Status:          domain.ConversationActive,
		ExpiresAt:       time.Now().Add(24 * time.Hour),
		LastActivityAt:  time.Now(),
		CreatedAt:       time.Now(),
	})
	if err != nil {
		t.Fatalf("seed conversation %s: %v", id, err)
	}
	return conv
}

// beginUpload is the common happy-path BeginUpload call used to set up
// CompleteUpload/OpenDownload/ExpireAttachments tests.
func beginUpload(t *testing.T, svc *Service, conv domain.Conversation, direction domain.AttachmentDirection, size int64) domain.Attachment {
	t.Helper()
	att, err := svc.BeginUpload(context.Background(), conv.OwnerID, conv.PeerID, conv.ID, direction, "image/png", "a.png", size)
	if err != nil {
		t.Fatalf("begin upload: %v", err)
	}
	return att
}

// --- BeginUpload ---

func TestBeginUploadHappyPath(t *testing.T) {
	cfg := testConfig()
	svc, st, clk, _ := newFixture(t, cfg)
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)

	att, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentOwnerToPeer, "image/png", "shot.png", 10)
	if err != nil {
		t.Fatalf("begin upload: %v", err)
	}
	if att.Status != domain.AttachmentPendingUpload {
		t.Fatalf("status = %s, want pending_upload", att.Status)
	}
	if att.BlobKey != att.ID {
		t.Fatalf("blobKey = %s, want == id %s", att.BlobKey, att.ID)
	}
	if !att.ExpiresAt.Equal(clk.Now().Add(cfg.AttachmentRequestTTL)) {
		t.Fatalf("expiresAt = %v, want now+requestTTL = %v", att.ExpiresAt, clk.Now().Add(cfg.AttachmentRequestTTL))
	}
	got, err := st.Attachments().GetAttachment(ctx, att.ID)
	if err != nil || got.ID != att.ID {
		t.Fatalf("GetAttachment = %+v, err %v", got, err)
	}
}

func TestBeginUploadInvalidDirectionRejected(t *testing.T) {
	svc, st, _, _ := newFixture(t, testConfig())
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)
	before := st.AuditLen()

	_, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentDirection("bogus"), "image/png", "a.png", 10)
	if !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("err = %v, want validation", err)
	}
	if st.AuditLen() != before+1 {
		t.Fatalf("audit len = %d, want %d (denial must be audited)", st.AuditLen(), before+1)
	}
}

// TestBeginUploadConversationMismatchIndistinguishable covers the
// existence-oracle finding at the conversation-lookup choke point: a
// nonexistent conversation id and a conversation that exists but is bound to
// a different peer must produce the same (ErrUnauthorized) outcome.
func TestBeginUploadConversationMismatchIndistinguishable(t *testing.T) {
	svc, st, _, _ := newFixture(t, testConfig())
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)

	_, errMissing := svc.BeginUpload(ctx, ownerID, peerID, "conv_does_not_exist", domain.AttachmentOwnerToPeer, "image/png", "a.png", 10)
	_, errWrongPeer := svc.BeginUpload(ctx, ownerID, "peerOther", conv.ID, domain.AttachmentOwnerToPeer, "image/png", "a.png", 10)

	if !errors.Is(errMissing, domain.ErrUnauthorized) || !errors.Is(errWrongPeer, domain.ErrUnauthorized) {
		t.Fatalf("errors = (%v, %v), want both unauthorized", errMissing, errWrongPeer)
	}
}

func TestBeginUploadMissingMimeOrNameRejected(t *testing.T) {
	svc, st, _, _ := newFixture(t, testConfig())
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)

	if _, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentOwnerToPeer, "  ", "a.png", 10); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("empty mime err = %v, want validation", err)
	}
	if _, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentOwnerToPeer, "image/png", "\t", 10); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("empty name err = %v, want validation", err)
	}
}

func TestBeginUploadDeclaredSizeOverLimitRejected(t *testing.T) {
	cfg := testConfig()
	cfg.AttachmentMaxBytes = 8
	svc, st, _, _ := newFixture(t, cfg)
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)

	if _, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentOwnerToPeer, "image/png", "a.png", 9); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("err = %v, want validation", err)
	}
	// Exactly at the limit must still be accepted.
	if _, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentOwnerToPeer, "image/png", "b.png", 8); err != nil {
		t.Fatalf("at-limit declared size unexpectedly rejected: %v", err)
	}
	if _, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentOwnerToPeer, "image/png", "c.png", -1); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("negative size err = %v, want validation", err)
	}
}

func TestBeginUploadDailyQuotaExceeded(t *testing.T) {
	cfg := testConfig()
	cfg.PeerAttachmentDailyCap = 1
	svc, st, _, _ := newFixture(t, cfg)
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)

	if _, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentOwnerToPeer, "image/png", "a.png", 10); err != nil {
		t.Fatalf("1st begin upload: %v", err)
	}
	before := st.AuditLen()
	_, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentOwnerToPeer, "image/png", "b.png", 10)
	if !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("2nd begin upload err = %v, want quota exceeded", err)
	}
	if st.AuditLen() <= before {
		t.Fatalf("quota denial not audited")
	}
}

// TestBeginUploadQuotaReleasedOnCreateFailure proves the quota reservation
// taken before CreateAttachment is undone if persisting the row fails, so a
// transient store error never permanently burns a peer's daily cap slot.
func TestBeginUploadQuotaReleasedOnCreateFailure(t *testing.T) {
	cfg := testConfig()
	cfg.PeerAttachmentDailyCap = 1
	base := inmem.New()
	failing := &failOnceAttachmentRepo{AttachmentRepo: base.Attachments(), failNext: true}
	st := &wrappedStore{Store: base, atts: failing}
	clk := domain.NewManualClock(time.Now())
	svc, err := NewService(st, clk, newFakeBlobstore(), cfg)
	if err != nil {
		t.Fatalf("new service: %v", err)
	}
	ctx := context.Background()
	conv := seedConversation(t, base, "conv_1", ownerID, peerID)

	if _, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentOwnerToPeer, "image/png", "a.png", 10); err == nil {
		t.Fatal("expected simulated store failure to propagate")
	}
	// The quota slot burned by the failed attempt must have been released:
	// despite dailyCap=1, a second (now-healthy) attempt still succeeds.
	if _, err := svc.BeginUpload(ctx, ownerID, peerID, conv.ID, domain.AttachmentOwnerToPeer, "image/png", "b.png", 10); err != nil {
		t.Fatalf("begin upload after release: %v", err)
	}
}

// --- CompleteUpload ---

func TestCompleteUploadAndDownloadRoundTrip(t *testing.T) {
	cfg := testConfig()
	svc, st, clk, _ := newFixture(t, cfg)
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)
	att := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 5)

	content := []byte("hello")
	sum := sha256.Sum256(content)
	clk.Advance(time.Minute)
	stored, err := svc.CompleteUpload(ctx, ownerID, att.ID, bytes.NewReader(content), sum[:])
	if err != nil {
		t.Fatalf("complete upload: %v", err)
	}
	if stored.Status != domain.AttachmentStored {
		t.Fatalf("status = %s, want stored", stored.Status)
	}
	if stored.SizeBytes != int64(len(content)) {
		t.Fatalf("sizeBytes = %d, want %d", stored.SizeBytes, len(content))
	}
	if !bytes.Equal(stored.SHA256, sum[:]) {
		t.Fatalf("sha256 = %x, want %x", stored.SHA256, sum)
	}
	if !stored.ExpiresAt.Equal(clk.Now().Add(cfg.AttachmentTTL)) {
		t.Fatalf("expiresAt = %v, want now+ttl = %v", stored.ExpiresAt, clk.Now().Add(cfg.AttachmentTTL))
	}

	// Round trip: both owner and peer are participants and can download.
	for _, actor := range []string{ownerID, peerID} {
		gotAtt, rc, err := svc.OpenDownload(ctx, actor, att.ID)
		if err != nil {
			t.Fatalf("open download as %s: %v", actor, err)
		}
		gotBytes, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			t.Fatalf("read as %s: %v", actor, err)
		}
		if !bytes.Equal(gotBytes, content) {
			t.Fatalf("content as %s = %q, want %q", actor, gotBytes, content)
		}
		if gotAtt.ID != att.ID {
			t.Fatalf("attachment id as %s = %s, want %s", actor, gotAtt.ID, att.ID)
		}
	}
}

func TestCompleteUploadHashMismatchRejected(t *testing.T) {
	svc, st, _, blobs := newFixture(t, testConfig())
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)
	att := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 5)

	wrongSum := sha256.Sum256([]byte("different"))
	_, err := svc.CompleteUpload(ctx, ownerID, att.ID, bytes.NewReader([]byte("hello")), wrongSum[:])
	if !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("err = %v, want validation", err)
	}
	if blobs.has(att.BlobKey) {
		t.Fatal("blob left behind after hash mismatch rejection")
	}
	got, err := st.Attachments().GetAttachment(ctx, att.ID)
	if err != nil || got.Status != domain.AttachmentPendingUpload {
		t.Fatalf("status = %+v, err %v, want still pending_upload", got, err)
	}
}

func TestCompleteUploadSizeOverLimitRejected(t *testing.T) {
	cfg := testConfig()
	cfg.AttachmentMaxBytes = 4
	svc, st, _, blobs := newFixture(t, cfg)
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)
	// Declared size is advisory and within limit; the actual streamed body
	// below exceeds the real cap.
	att := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 4)

	_, err := svc.CompleteUpload(ctx, ownerID, att.ID, bytes.NewReader([]byte("too-long-body")), nil)
	if !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("err = %v, want validation", err)
	}
	if blobs.has(att.BlobKey) {
		t.Fatal("oversized blob left behind after rejection")
	}
}

func TestCompleteUploadWrongActorRejected(t *testing.T) {
	svc, st, _, _ := newFixture(t, testConfig())
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)
	att := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 5)

	if _, err := svc.CompleteUpload(ctx, "someone_else", att.ID, bytes.NewReader([]byte("hello")), nil); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("err = %v, want unauthorized", err)
	}
}

func TestCompleteUploadNotPendingRejected(t *testing.T) {
	svc, st, _, _ := newFixture(t, testConfig())
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)
	att := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 5)

	if _, err := svc.CompleteUpload(ctx, ownerID, att.ID, bytes.NewReader([]byte("hello")), nil); err != nil {
		t.Fatalf("1st complete: %v", err)
	}
	if _, err := svc.CompleteUpload(ctx, ownerID, att.ID, bytes.NewReader([]byte("again")), nil); !errors.Is(err, domain.ErrInvalidState) {
		t.Fatalf("2nd complete err = %v, want invalid state", err)
	}
}

// --- OpenDownload ---

// TestOpenDownloadNoExistenceOracle covers the ADR-009 "no existence oracle"
// requirement: a reference to an attachment id that was never created and a
// reference to an attachment that exists but belongs to someone else must be
// indistinguishable (same wrapped sentinel and identical error text).
func TestOpenDownloadNoExistenceOracle(t *testing.T) {
	svc, st, _, _ := newFixture(t, testConfig())
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)
	att := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 5)
	if _, err := svc.CompleteUpload(ctx, ownerID, att.ID, bytes.NewReader([]byte("hello")), nil); err != nil {
		t.Fatalf("complete: %v", err)
	}

	_, _, errMissing := svc.OpenDownload(ctx, "peerC", "att_does_not_exist")
	_, _, errNotOwned := svc.OpenDownload(ctx, "peerC", att.ID)

	if !errors.Is(errMissing, domain.ErrUnauthorized) || !errors.Is(errNotOwned, domain.ErrUnauthorized) {
		t.Fatalf("errors = (%v, %v), want both unauthorized", errMissing, errNotOwned)
	}
	if errMissing.Error() != errNotOwned.Error() {
		t.Fatalf("responses distinguishable: missing=%q vs not-owned=%q (existence oracle leak)", errMissing, errNotOwned)
	}
}

func TestOpenDownloadNotStoredRejected(t *testing.T) {
	svc, st, _, _ := newFixture(t, testConfig())
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)
	att := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 5) // still pending

	if _, _, err := svc.OpenDownload(ctx, ownerID, att.ID); !errors.Is(err, domain.ErrInvalidState) {
		t.Fatalf("err = %v, want invalid state", err)
	}
}

func TestOpenDownloadBlobGetErrorPropagates(t *testing.T) {
	svc, st, _, blobs := newFixture(t, testConfig())
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)
	att := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 5)
	if _, err := svc.CompleteUpload(ctx, ownerID, att.ID, bytes.NewReader([]byte("hello")), nil); err != nil {
		t.Fatalf("complete: %v", err)
	}
	// Simulate the blob vanishing out from under otherwise-valid metadata.
	if err := blobs.Delete(ctx, att.BlobKey); err != nil {
		t.Fatalf("delete blob: %v", err)
	}

	if _, _, err := svc.OpenDownload(ctx, ownerID, att.ID); err == nil {
		t.Fatal("expected blob Get error to propagate")
	}
}

// --- ExpireAttachments ---

func TestExpireAttachmentsSweepsExpiredAndDeletesBlobs(t *testing.T) {
	cfg := testConfig()
	svc, st, clk, blobs := newFixture(t, cfg)
	ctx := context.Background()
	conv := seedConversation(t, st, "conv_1", ownerID, peerID)

	// att1: stored, will expire via the (longer) stored TTL.
	att1 := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 5)
	if _, err := svc.CompleteUpload(ctx, ownerID, att1.ID, bytes.NewReader([]byte("hello")), nil); err != nil {
		t.Fatalf("complete att1: %v", err)
	}
	// att2: left pending; ListExpiredAttachments is status-agnostic so a
	// stale pending_upload row is swept via the (shorter) request TTL too.
	att2 := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 5)

	clk.Advance(100 * time.Hour) // past both ttl(72h) and requestTTL(2m)

	// att3: created fresh relative to the advanced clock, must survive.
	att3 := beginUpload(t, svc, conv, domain.AttachmentOwnerToPeer, 5)

	n, err := svc.ExpireAttachments(ctx)
	if err != nil {
		t.Fatalf("expire: %v", err)
	}
	if n != 2 {
		t.Fatalf("expired count = %d, want 2", n)
	}
	if _, err := st.Attachments().GetAttachment(ctx, att1.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("att1 metadata still present: %v", err)
	}
	if _, err := st.Attachments().GetAttachment(ctx, att2.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("att2 metadata still present: %v", err)
	}
	if blobs.has(att1.BlobKey) {
		t.Fatal("att1 blob left behind after expiry")
	}
	if _, err := st.Attachments().GetAttachment(ctx, att3.ID); err != nil {
		t.Fatalf("att3 (fresh relative to advanced clock) unexpectedly swept: %v", err)
	}
}

// TestExpireAttachmentsSkipsAlreadyDeletedWithoutAborting covers the
// documented concurrent-sweep race: a candidate whose DeleteAttachment races
// with another sweeper and returns ErrNotFound must be skipped (not counted,
// not treated as a fatal error), while the sweep still finishes the rest of
// the batch.
func TestExpireAttachmentsSkipsAlreadyDeletedWithoutAborting(t *testing.T) {
	cfg := testConfig()
	base := inmem.New()
	clk := domain.NewManualClock(time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC))
	ctx := context.Background()
	conv := seedConversation(t, base, "conv_1", ownerID, peerID)

	plainSvc, err := NewService(base, clk, newFakeBlobstore(), cfg)
	if err != nil {
		t.Fatalf("new plain service: %v", err)
	}
	att := beginUpload(t, plainSvc, conv, domain.AttachmentOwnerToPeer, 5)

	ghost := domain.Attachment{
		ID: "att_ghost_gone", OwnerID: ownerID, PeerID: peerID,
		Status: domain.AttachmentStored, ExpiresAt: clk.Now(), BlobKey: "att_ghost_gone",
	}
	ghostRepo := &expireGhostRepo{AttachmentRepo: base.Attachments(), ghost: ghost}
	st := &wrappedStore{Store: base, atts: ghostRepo}
	svc, err := NewService(st, clk, newFakeBlobstore(), cfg)
	if err != nil {
		t.Fatalf("new wrapped service: %v", err)
	}

	clk.Advance(100 * time.Hour)
	n, err := svc.ExpireAttachments(ctx)
	if err != nil {
		t.Fatalf("expire must not abort on an already-deleted ghost row: %v", err)
	}
	if n != 1 {
		t.Fatalf("expired count = %d, want 1 (the real row, not the ghost)", n)
	}
	if _, err := base.Attachments().GetAttachment(ctx, att.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("real attachment still present after sweep: %v", err)
	}
}
