// Package attachment manages metadata-backed blobs. Metadata is created before
// bytes so cleanup may leave only reclaimable rows, never untracked blobs.
package attachment

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/openclaw/superlink/hub/internal/blobstore"
	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
)

// Denials share one action and use non-secret reason codes.
const (
	actionAttachmentUploaded   = "attachment.uploaded"
	actionAttachmentDownloaded = "attachment.downloaded"
	actionAttachmentExpired    = "attachment.expired"
	actionAttachmentDenied     = "attachment.denied"

	decisionAllow = "allow"
	decisionDeny  = "deny"

	reasonWrongOwner      = "wrong_owner"
	reasonWrongPeer       = "wrong_peer"
	reasonWrongActor      = "wrong_actor"
	reasonInvalidMetadata = "invalid_metadata"
	reasonTooLarge        = "attachment_too_large"
	reasonNotPending      = "attachment_not_pending"
	reasonNotStored       = "attachment_not_stored"
	reasonHashMismatch    = "attachment_hash_mismatch"
)

// Service implements concurrent upload, download, and expiry.
type Service struct {
	store domain.Store
	clock domain.Clock
	blobs blobstore.Blobstore
	quota *AttachmentQuota

	maxBytes   int64         // HUB_ATTACHMENT_MAX_BYTES; caps a single attachment blob
	ttl        time.Duration // HUB_ATTACHMENT_TTL; retention once stored
	requestTTL time.Duration // HUB_ATTACHMENT_REQUEST_TTL; pending_upload deadline
}

// Option customises Service construction.
type Option func(*Service)

// WithQuota overrides the default AttachmentQuota.
func WithQuota(q *AttachmentQuota) Option { return func(s *Service) { s.quota = q } }

// NewService requires durable metadata, time, and blob dependencies.
func NewService(store domain.Store, clock domain.Clock, blobs blobstore.Blobstore, cfg config.Config, opts ...Option) (*Service, error) {
	if store == nil || clock == nil || blobs == nil {
		return nil, errors.New("attachment: store, clock and blobstore are required")
	}
	s := &Service{
		store:      store,
		clock:      clock,
		blobs:      blobs,
		maxBytes:   int64(cfg.AttachmentMaxBytes),
		ttl:        cfg.AttachmentTTL,
		requestTTL: cfg.AttachmentRequestTTL,
	}
	s.quota = NewAttachmentQuota(cfg.PeerAttachmentDailyCap)
	for _, o := range opts {
		o(s)
	}
	return s, nil
}

// BeginUpload validates participants and size before creating pending metadata.
func (s *Service) BeginUpload(ctx context.Context, ownerID, peerID, conversationID string, direction domain.AttachmentDirection, mimeType, name string, declaredSize int64) (domain.Attachment, error) {
	actorID := actorFor(ownerID, peerID, direction)

	if !direction.Valid() {
		s.audit(ctx, actorID, actionAttachmentDenied, &conversationID, decisionDeny, reasonInvalidMetadata, nil)
		return domain.Attachment{}, fmt.Errorf("begin upload: invalid direction: %w", domain.ErrValidation)
	}

	conv, err := s.store.Conversations().GetConversation(ctx, conversationID)
	if err != nil || conv.OwnerID != ownerID || conv.PeerID != peerID {
		// Missing and foreign conversations remain indistinguishable.
		s.audit(ctx, actorID, actionAttachmentDenied, &conversationID, decisionDeny, reasonWrongPeer, nil)
		return domain.Attachment{}, fmt.Errorf("begin upload: %w", domain.ErrUnauthorized)
	}

	if strings.TrimSpace(mimeType) == "" || strings.TrimSpace(name) == "" {
		s.audit(ctx, actorID, actionAttachmentDenied, &conversationID, decisionDeny, reasonInvalidMetadata, nil)
		return domain.Attachment{}, fmt.Errorf("begin upload: mime type and name are required: %w", domain.ErrValidation)
	}
	if declaredSize < 0 || declaredSize > s.maxBytes {
		s.audit(ctx, actorID, actionAttachmentDenied, &conversationID, decisionDeny, reasonTooLarge, map[string]any{"declaredSize": declaredSize})
		return domain.Attachment{}, fmt.Errorf("begin upload: declared size %d exceeds max %d: %w", declaredSize, s.maxBytes, domain.ErrValidation)
	}

	now := s.clock.Now()

	// Reserve quota before creating metadata.
	quotaID := quotaActor(ctx, peerID)
	if err := s.quota.Acquire(quotaID, now); err != nil {
		var qe *QuotaError
		reason := ReasonDailyCap
		if errors.As(err, &qe) {
			reason = qe.Reason
		}
		s.audit(ctx, actorID, actionAttachmentDenied, &conversationID, decisionDeny, reason, nil)
		return domain.Attachment{}, fmt.Errorf("begin upload: %w", err)
	}

	id := domain.NewID(domain.PrefixAttachment)
	att := domain.Attachment{
		ID:             id,
		OwnerID:        ownerID,
		PeerID:         peerID,
		ConversationID: conversationID,
		Direction:      direction,
		MimeType:       mimeType,
		Name:           name,
		SizeBytes:      declaredSize,
		BlobKey:        id, // the blob key reuses the attachment's own domain id
		Status:         domain.AttachmentPendingUpload,
		ExpiresAt:      now.Add(s.requestTTL),
		CreatedAt:      now,
	}
	created, err := s.store.Attachments().CreateAttachment(ctx, att)
	if err != nil {
		s.quota.Release(quotaID, now) // undo the reservation on failure
		return domain.Attachment{}, fmt.Errorf("begin upload: %w", err)
	}
	return created, nil
}

// CompleteUpload streams a bounded, optionally hash-checked pending blob.
func (s *Service) CompleteUpload(ctx context.Context, actorID, attachmentID string, r io.Reader, expectedSHA256 []byte) (domain.Attachment, error) {
	att, err := s.store.Attachments().GetAttachment(ctx, attachmentID)
	if err != nil || !isParticipant(att, actorID) {
		s.audit(ctx, actorID, actionAttachmentDenied, &attachmentID, decisionDeny, reasonWrongActor, nil)
		return domain.Attachment{}, fmt.Errorf("complete upload: %w", domain.ErrUnauthorized)
	}
	if att.Status != domain.AttachmentPendingUpload {
		s.audit(ctx, actorID, actionAttachmentDenied, &attachmentID, decisionDeny, reasonNotPending, map[string]any{"status": string(att.Status)})
		return domain.Attachment{}, fmt.Errorf("complete upload: attachment %s status %s: %w", attachmentID, att.Status, domain.ErrInvalidState)
	}

	now := s.clock.Now()
	h := sha256.New()
	counting := &countingReader{r: io.TeeReader(io.LimitReader(r, s.maxBytes+1), h)}
	if err := s.blobs.Put(ctx, att.BlobKey, counting); err != nil {
		return domain.Attachment{}, fmt.Errorf("complete upload: %w", err)
	}

	// LimitReader truncates silently; detect overflow from the counted byte.
	if counting.n > s.maxBytes {
		_ = s.blobs.Delete(ctx, att.BlobKey)
		s.audit(ctx, actorID, actionAttachmentDenied, &attachmentID, decisionDeny, reasonTooLarge, map[string]any{"sizeBytes": counting.n})
		return domain.Attachment{}, fmt.Errorf("complete upload: attachment %s exceeds max %d bytes: %w", attachmentID, s.maxBytes, domain.ErrValidation)
	}
	sum := h.Sum(nil)
	if len(expectedSHA256) > 0 && !bytes.Equal(sum, expectedSHA256) {
		_ = s.blobs.Delete(ctx, att.BlobKey)
		s.audit(ctx, actorID, actionAttachmentDenied, &attachmentID, decisionDeny, reasonHashMismatch, nil)
		return domain.Attachment{}, fmt.Errorf("complete upload: attachment %s hash mismatch: %w", attachmentID, domain.ErrValidation)
	}

	// Replace the pending deadline with the stored retention deadline.
	stored, err := s.store.Attachments().MarkStored(ctx, att.ID, sum, counting.n, now.Add(s.ttl))
	if err != nil {
		_ = s.blobs.Delete(ctx, att.BlobKey)
		return domain.Attachment{}, fmt.Errorf("complete upload: %w", err)
	}
	s.audit(ctx, actorID, actionAttachmentUploaded, &stored.ID, decisionAllow, "", map[string]any{"sizeBytes": stored.SizeBytes})
	return stored, nil
}

// Stat returns metadata for a participant. It does not open the blob and does
// not record a download, so an authorization check can use it without looking
// like a fetch.
func (s *Service) Stat(ctx context.Context, actorID, attachmentID string) (domain.Attachment, error) {
	att, err := s.store.Attachments().GetAttachment(ctx, attachmentID)
	if err != nil || !isParticipant(att, actorID) {
		return domain.Attachment{}, fmt.Errorf("stat attachment: %w", domain.ErrUnauthorized)
	}
	if att.Status != domain.AttachmentStored {
		return domain.Attachment{}, fmt.Errorf("stat attachment: %w", domain.ErrInvalidState)
	}
	return att, nil
}

// OpenDownload returns a stored blob only to a participant; callers must close it.
func (s *Service) OpenDownload(ctx context.Context, actorID, attachmentID string) (domain.Attachment, io.ReadCloser, error) {
	att, err := s.store.Attachments().GetAttachment(ctx, attachmentID)
	if err != nil || !isParticipant(att, actorID) {
		s.audit(ctx, actorID, actionAttachmentDenied, &attachmentID, decisionDeny, reasonWrongActor, nil)
		return domain.Attachment{}, nil, fmt.Errorf("open download: %w", domain.ErrUnauthorized)
	}
	if att.Status != domain.AttachmentStored {
		s.audit(ctx, actorID, actionAttachmentDenied, &attachmentID, decisionDeny, reasonNotStored, map[string]any{"status": string(att.Status)})
		return domain.Attachment{}, nil, fmt.Errorf("open download: attachment %s status %s: %w", attachmentID, att.Status, domain.ErrInvalidState)
	}
	rc, err := s.blobs.Get(ctx, att.BlobKey)
	if err != nil {
		return domain.Attachment{}, nil, fmt.Errorf("open download: %w", err)
	}
	s.audit(ctx, actorID, actionAttachmentDownloaded, &att.ID, decisionAllow, "", nil)
	return att, rc, nil
}

// ExpireAttachments removes expired pending/stored blobs and metadata.
func (s *Service) ExpireAttachments(ctx context.Context) (int, error) {
	now := s.clock.Now()
	candidates, err := s.store.Attachments().ListExpiredAttachments(ctx, now, 100)
	if err != nil {
		return 0, fmt.Errorf("expire attachments: %w", err)
	}
	expired := 0
	for _, a := range candidates {
		_ = s.blobs.Delete(ctx, a.BlobKey)
		if err := s.store.Attachments().DeleteAttachment(ctx, a.ID); err != nil {
			if errors.Is(err, domain.ErrNotFound) {
				continue // concurrent sweep already removed it
			}
			return expired, fmt.Errorf("expire attachments: %w", err)
		}
		s.audit(ctx, a.OwnerID, actionAttachmentExpired, &a.ID, decisionAllow, "", map[string]any{"peerId": a.PeerID, "status": string(a.Status)})
		expired++
	}
	return expired, nil
}

// actorFor attributes an upload direction to its initiating party.
func actorFor(ownerID, peerID string, direction domain.AttachmentDirection) string {
	if direction == domain.AttachmentPeerToOwner {
		return peerID
	}
	return ownerID
}

func isParticipant(att domain.Attachment, actorID string) bool {
	return actorID == att.OwnerID || actorID == att.PeerID
}

// countingReader tracks bytes during the single streamed hash/write pass.
type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// audit records only identifiers, sizes, and reason codes.
func (s *Service) audit(ctx context.Context, actorID, action string, target *string, decision, reason string, extra map[string]any) {
	meta := map[string]any{}
	if reason != "" {
		meta["reason"] = reason
	}
	for k, v := range extra {
		meta[k] = v
	}
	b, _ := json.Marshal(meta)
	_ = s.store.Audit().Append(ctx, domain.AuditEvent{
		ID:         domain.NewID(domain.PrefixAudit),
		ActorID:    actorID,
		Action:     action,
		TargetID:   target,
		Decision:   decision,
		Metadata:   b,
		HappenedAt: s.clock.Now(),
	})
}
