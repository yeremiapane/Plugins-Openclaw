package attachment

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

// ReasonDailyCap is the stable, non-sensitive reason code recorded in audit
// metadata and returned to callers when a peer's daily attachment-upload cap
// is exhausted.
const ReasonDailyCap = "attachment_daily_cap"

// ErrQuotaExceeded is the sentinel every quota denial wraps. Callers match it
// with errors.Is; the concrete *QuotaError carries the specific reason code.
var ErrQuotaExceeded = errors.New("attachment quota exceeded")

// QuotaError is the typed quota denial. It reports as ErrQuotaExceeded for
// errors.Is.
type QuotaError struct {
	Reason string
}

func (e *QuotaError) Error() string { return fmt.Sprintf("%s: %s", ErrQuotaExceeded, e.Reason) }

// Is lets errors.Is(err, ErrQuotaExceeded) succeed for any QuotaError.
func (e *QuotaError) Is(target error) bool { return target == ErrQuotaExceeded }

// AttachmentQuota enforces a per-peer, per-UTC-day cap on attachment uploads.
// It is intentionally separate from conversation.QuotaLimiter: an attachment
// upload is not a conversation turn/request, so it is metered independently
// (a peer could otherwise be throttled out of band by consuming the request
// quota, or vice versa, bypass the attachment cap entirely). Safe for
// concurrent use; deterministic under an injected now (never read directly).
type AttachmentQuota struct {
	mu       sync.Mutex
	dailyCap int // <=0 disables the cap
	peers    map[string]*peerCounter
}

type peerCounter struct {
	day   string // UTC date key "2006-01-02"
	count int
}

// NewAttachmentQuota builds an AttachmentQuota from the configured daily cap
// (HUB_PEER_ATTACHMENT_DAILY_CAP).
func NewAttachmentQuota(dailyCap int) *AttachmentQuota {
	return &AttachmentQuota{dailyCap: dailyCap, peers: map[string]*peerCounter{}}
}

// Acquire checks peerID's daily attachment-upload cap at now and, if under
// cap, reserves one slot. The cap is evaluated BEFORE reserving so a denial
// reserves nothing. On exhaustion it returns a *QuotaError with ReasonDailyCap.
func (q *AttachmentQuota) Acquire(peerID string, now time.Time) error {
	q.mu.Lock()
	defer q.mu.Unlock()

	pc := q.peers[peerID]
	if pc == nil {
		pc = &peerCounter{day: dayKey(now)}
		q.peers[peerID] = pc
	}
	// Roll the daily counter when the UTC day changes.
	if d := dayKey(now); pc.day != d {
		pc.day = d
		pc.count = 0
	}

	if q.dailyCap > 0 && pc.count >= q.dailyCap {
		return &QuotaError{Reason: ReasonDailyCap}
	}
	pc.count++
	return nil
}

// Release undoes a reservation made by Acquire (used when a later step in
// BeginUpload fails after the quota slot was reserved). A release that lands
// after a UTC day rollover, or for a peer with no tracked reservation, is a
// safe no-op (the counter has already reset; there is nothing to give back).
func (q *AttachmentQuota) Release(peerID string, now time.Time) {
	q.mu.Lock()
	defer q.mu.Unlock()
	pc := q.peers[peerID]
	if pc == nil || pc.day != dayKey(now) {
		return
	}
	if pc.count > 0 {
		pc.count--
	}
}

func dayKey(t time.Time) string { return t.UTC().Format("2006-01-02") }

type quotaActorKey struct{}

// WithQuotaActor counts an upload against actor instead of the destination peer.
func WithQuotaActor(ctx context.Context, actor string) context.Context {
	return context.WithValue(ctx, quotaActorKey{}, actor)
}

func quotaActor(ctx context.Context, fallback string) string {
	if id, ok := ctx.Value(quotaActorKey{}).(string); ok && id != "" {
		return id
	}
	return fallback
}
