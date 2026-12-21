package api

import (
	"net/http"
	"sync"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// linkRate counts messages per link and sender over a sliding hour. It lives
// in memory: a Hub restart forgets it, which only ever loosens the cap for
// one hour.
type linkRate struct {
	mu   sync.Mutex
	hits map[string][]time.Time
}

func newLinkRate() *linkRate { return &linkRate{hits: map[string][]time.Time{}} }

// take records one message and reports whether it fits under limit.
func (l *linkRate) take(key string, limit int, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	cut := now.Add(-time.Hour)
	kept := l.hits[key][:0]
	for _, t := range l.hits[key] {
		if t.After(cut) {
			kept = append(kept, t)
		}
	}
	if len(kept) >= limit {
		l.hits[key] = kept
		return false
	}
	l.hits[key] = append(kept, now)
	return true
}

// Reasons a link policy can refuse a message. They are plain words the peer
// CLI prints; they never contain the policy itself.
const (
	reasonInactive  = "outside the hours the admin allows for this link"
	reasonRate      = "this link has reached its hourly message limit"
	reasonQuestion  = "the question is longer than this link allows"
	reasonMime      = "this link does not allow that file type"
	reasonFileBytes = "the file is larger than this link allows"
	reasonAgents    = "this link does not allow that agent to talk to that agent"
)

func writePolicyProblem(w http.ResponseWriter, status int, reason string) {
	if status == http.StatusTooManyRequests {
		writeQuotaProblem(w, reason)
		return
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	writeProblemBody(w, status, reason)
}

// enforceLinkPolicy applies the admin's per-link policy to one message. The
// caller has already loaded the link. text is the question (empty for an
// upload or clarification), refs the files it carries, and counts says whether
// it uses the hourly cap. A zero policy allows the message. A refusal is
// written and audited here.
func (rt *Router) enforceLinkPolicy(w http.ResponseWriter, r *http.Request, me domain.Peer, link domain.PeerLink, to string, action string, text string, refs []protocolv1.AttachmentRef, counts bool) bool {
	if link.Policy.IsZero() {
		return true
	}
	p := link.Policy
	now := time.Now().UTC()
	deny := func(status int, reason string) bool {
		rt.auditLink(r.Context(), me.ID, action, to, "deny", map[string]string{"from": me.ID, "to": to, "linkId": link.ID, "policy": reason})
		writePolicyProblem(w, status, reason)
		return false
	}
	if !p.ActiveAt(now) {
		return deny(http.StatusForbidden, reasonInactive)
	}
	if p.MaxQuestionBytes > 0 && len(text) > p.MaxQuestionBytes {
		return deny(http.StatusForbidden, reasonQuestion)
	}
	for _, ref := range refs {
		if !p.AllowsMime(ref.MimeType) {
			return deny(http.StatusForbidden, reasonMime)
		}
		if p.MaxAttachmentBytes > 0 && ref.SizeBytes > int64(p.MaxAttachmentBytes) {
			return deny(http.StatusForbidden, reasonFileBytes)
		}
	}
	if counts && p.MaxMessagesPerHour > 0 && rt.linkRate != nil &&
		!rt.linkRate.take(link.ID+"|"+me.ID, p.MaxMessagesPerHour, now) {
		return deny(http.StatusTooManyRequests, reasonRate)
	}
	return true
}

// linkUploadGate is enforceLinkPolicy for a raw upload, where the type and size
// come from headers rather than a reference.
func (rt *Router) linkUploadGate(w http.ResponseWriter, r *http.Request, me domain.Peer, link domain.PeerLink, to, mime string, size int64) bool {
	return rt.enforceLinkPolicy(w, r, me, link, to, "link.attach", "", []protocolv1.AttachmentRef{{MimeType: mime, SizeBytes: size}}, false)
}
