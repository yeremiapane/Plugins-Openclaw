package domain

import (
	"context"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Governance is the owner-wide AI governance policy. Every field is optional:
// an empty approved list means "not enforced", so a fresh Hub flags nothing.
type Governance struct {
	// ApprovedSkills and ApprovedModels name what agents may use. A skill or
	// model outside a non-empty list is flagged as drift on the dashboard.
	ApprovedSkills []string `json:"approvedSkills"`
	ApprovedModels []string `json:"approvedModels"`
	// AuditRetentionDays deletes audit events older than this many days (0 = keep).
	AuditRetentionDays int `json:"auditRetentionDays"`
	// MessageRetentionDays replaces the text of messages older than this many days
	// with a marker (0 = keep). The conversation and its audit trail stay.
	MessageRetentionDays int `json:"messageRetentionDays"`
	// MaskExports hides emails, phone numbers and key-like strings in audit
	// views and exports.
	MaskExports bool      `json:"maskExports"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

const (
	MaxGovernanceListItems = 200
	maxGovernanceItemLen   = 120
	MaxRetentionDays       = 3650
	// A retention shorter than a week would erase evidence before anyone reads it.
	MinRetentionDays = 7
)

// RetentionMarker replaces a message text once retention has removed it.
const RetentionMarker = "[removed by the retention policy]"

var governanceItemRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$`)

func normalizeNames(in []string) ([]string, error) {
	seen := map[string]bool{}
	out := []string{}
	for _, v := range in {
		v = strings.TrimSpace(v)
		if v == "" {
			continue
		}
		if len(v) > maxGovernanceItemLen || !governanceItemRe.MatchString(v) {
			return nil, fmt.Errorf("invalid name %q", v)
		}
		key := strings.ToLower(v)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, v)
	}
	if len(out) > MaxGovernanceListItems {
		return nil, fmt.Errorf("too many entries")
	}
	sort.Strings(out)
	return out, nil
}

// Normalize validates the document and returns the stored form.
func (g Governance) Normalize() (Governance, error) {
	var err error
	if g.ApprovedSkills, err = normalizeNames(g.ApprovedSkills); err != nil {
		return g, fmt.Errorf("approvedSkills: %w", err)
	}
	if g.ApprovedModels, err = normalizeNames(g.ApprovedModels); err != nil {
		return g, fmt.Errorf("approvedModels: %w", err)
	}
	for name, days := range map[string]int{"auditRetentionDays": g.AuditRetentionDays, "messageRetentionDays": g.MessageRetentionDays} {
		if days != 0 && (days < MinRetentionDays || days > MaxRetentionDays) {
			return g, fmt.Errorf("%s must be 0 or between %d and %d", name, MinRetentionDays, MaxRetentionDays)
		}
	}
	return g, nil
}

// GovernanceRepo stores one governance document per owner.
type GovernanceRepo interface {
	// GetGovernance returns the zero document (nothing enforced) when none was saved.
	GetGovernance(ctx context.Context, ownerID string) (Governance, error)
	PutGovernance(ctx context.Context, ownerID string, g Governance) error
	// PurgeAuditBefore deletes audit events older than cutoff and returns how many.
	PurgeAuditBefore(ctx context.Context, cutoff time.Time) (int, error)
	// RedactMessagesBefore replaces the text of settled messages older than cutoff
	// of one owner and returns how many it changed.
	RedactMessagesBefore(ctx context.Context, ownerID string, cutoff time.Time) (int, error)
}

// DriftItem is one agent that uses something the policy does not approve.
type DriftItem struct {
	// Subject is "owner" for an owner-side agent or the peer id.
	Subject string `json:"subject"`
	AgentID string `json:"agentId"`
	Runtime string `json:"runtime,omitempty"`
	// Kind is "skill" or "model".
	Kind string `json:"kind"`
	Name string `json:"name"`
}

func inList(list []string, name string) bool {
	for _, v := range list {
		if strings.EqualFold(v, name) {
			return true
		}
	}
	return false
}

// Drift lists what the reported agents use outside the approved lists. A list
// that is empty approves everything.
func (g Governance) Drift(subject string, agents []AgentInfo) []DriftItem {
	out := []DriftItem{}
	for _, a := range agents {
		if len(g.ApprovedModels) > 0 && a.Model != "" && !inList(g.ApprovedModels, a.Model) {
			out = append(out, DriftItem{Subject: subject, AgentID: a.ID, Runtime: a.Runtime, Kind: "model", Name: a.Model})
		}
		if len(g.ApprovedSkills) > 0 {
			for _, sk := range a.Skills {
				if !inList(g.ApprovedSkills, sk.Name) {
					out = append(out, DriftItem{Subject: subject, AgentID: a.ID, Runtime: a.Runtime, Kind: "skill", Name: sk.Name})
				}
			}
		}
	}
	return out
}

var (
	maskEmailRe = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
	// A phone number: optional +, then 9 to 15 digits that may be spaced or dashed.
	maskPhoneRe = regexp.MustCompile(`\+?\d(?:[\s-]?\d){8,14}`)
	// Long unbroken token-like strings (API keys, hashes, bearer values).
	maskTokenRe = regexp.MustCompile(`\b[A-Za-z0-9_-]{32,}\b`)
)

// Mask hides personal data and key-like strings in free text. It keeps the
// shape (first characters or the last four digits) so a reader can still tell
// two values apart.
func Mask(s string) string {
	s = maskEmailRe.ReplaceAllStringFunc(s, func(m string) string {
		at := strings.IndexByte(m, '@')
		if at <= 0 {
			return "***"
		}
		return m[:1] + "***" + m[at:]
	})
	s = maskTokenRe.ReplaceAllStringFunc(s, func(m string) string {
		// Ids the Hub itself prints (peer_..., conv_...) are not secrets.
		return m[:4] + "***"
	})
	s = maskPhoneRe.ReplaceAllStringFunc(s, func(m string) string {
		digits := 0
		for _, c := range m {
			if c >= '0' && c <= '9' {
				digits++
			}
		}
		if digits < 9 {
			return m
		}
		keep := m
		if len(keep) > 4 {
			keep = keep[len(keep)-4:]
		}
		return "***" + keep
	})
	return s
}
