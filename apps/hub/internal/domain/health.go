package domain

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"strings"
	"time"
	"unicode"
)

// Health issue kinds and severities. A plugin reports only these words.
const (
	HealthKindChannel = "channel" // a chat channel (WhatsApp, Telegram...) is down
	HealthKindAuth    = "auth"    // a model login expired or is about to
	HealthKindService = "service" // a gateway or background service stopped

	HealthError = "error"
	HealthWarn  = "warn"

	MaxHealthIssues = 50
	maxHealthText   = 200
	maxHealthMsg    = 300
	// HealthRetention is how long a resolved issue is kept before the sweep deletes it.
	HealthRetention = 7 * 24 * time.Hour
)

var (
	healthKeyRe  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$`)
	healthCodeRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,39}$`)
)

// HealthIssue is one problem on one machine.
type HealthIssue struct {
	ID         string     `json:"id"`
	PeerID     string     `json:"peerId"` // "" = the owner's own machine
	Key        string     `json:"key"`
	Kind       string     `json:"kind"`
	Severity   string     `json:"severity"`
	Subject    string     `json:"subject"`
	Code       string     `json:"code"`
	Message    string     `json:"message"`
	FirstSeen  time.Time  `json:"firstSeen"`
	LastSeen   time.Time  `json:"lastSeen"`
	ResolvedAt *time.Time `json:"resolvedAt,omitempty"`
	AckedAt    *time.Time `json:"ackedAt,omitempty"`
}

// HealthIssueID is stable for one (owner, machine, key), so an issue keeps its
// id across reports and the dashboard can name it in an acknowledge call.
func HealthIssueID(ownerID, peerID, key string) string {
	h := sha256.Sum256([]byte(ownerID + "\x00" + peerID + "\x00" + key))
	return "hlt_" + hex.EncodeToString(h[:12])
}

// ValidHealthID reports whether s has the shape HealthIssueID produces.
func ValidHealthID(s string) bool {
	if len(s) != 4+24 || !strings.HasPrefix(s, "hlt_") {
		return false
	}
	for _, c := range s[4:] {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

func cleanHealthText(s string, max int) (string, bool) {
	s = strings.TrimSpace(s)
	if s == "" || len(s) > max {
		return "", false
	}
	for _, r := range s {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return "", false
		}
	}
	return s, true
}

// NormalizeHealth validates a reported snapshot. Duplicate keys keep the first.
func NormalizeHealth(in []HealthIssue) ([]HealthIssue, bool) {
	if len(in) > MaxHealthIssues {
		return nil, false
	}
	seen := map[string]bool{}
	out := make([]HealthIssue, 0, len(in))
	for _, i := range in {
		i.Key = strings.TrimSpace(i.Key)
		if !healthKeyRe.MatchString(i.Key) || !healthCodeRe.MatchString(i.Code) {
			return nil, false
		}
		if i.Kind != HealthKindChannel && i.Kind != HealthKindAuth && i.Kind != HealthKindService {
			return nil, false
		}
		if i.Severity != HealthError && i.Severity != HealthWarn {
			return nil, false
		}
		var ok bool
		if i.Subject, ok = cleanHealthText(i.Subject, maxHealthText); !ok {
			return nil, false
		}
		if i.Message, ok = cleanHealthText(i.Message, maxHealthMsg); !ok {
			return nil, false
		}
		if seen[i.Key] {
			continue
		}
		seen[i.Key] = true
		out = append(out, i)
	}
	return out, true
}

// HealthRepo stores reported health issues.
type HealthRepo interface {
	// ReplaceHealth applies a full snapshot for one machine: present issues are
	// inserted or refreshed (reopened if they had resolved; an acknowledgement is
	// kept unless the severity got worse), absent open issues become resolved.
	ReplaceHealth(ctx context.Context, ownerID, peerID string, issues []HealthIssue, now time.Time) error
	// ListHealth returns open issues plus those resolved since `resolvedSince`.
	ListHealth(ctx context.Context, ownerID string, resolvedSince time.Time) ([]HealthIssue, error)
	// AckHealth marks an open issue acknowledged. ErrNotFound if none matches.
	AckHealth(ctx context.Context, ownerID, id string, now time.Time) (HealthIssue, error)
	// PruneHealth deletes one owner's issues resolved before `before`.
	PruneHealth(ctx context.Context, ownerID string, before time.Time) error
}
