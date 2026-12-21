package domain

import (
	"encoding/base64"
	"fmt"
	"strings"
	"time"
)

// Read-only listing types shared by storage backends and the admin API.
// Lists are newest-first and keyset-paginated on (created_at, id) so a page
// boundary can never skip or repeat rows that share a timestamp.

const (
	// DefaultListLimit applies when a caller supplies no limit.
	DefaultListLimit = 50
	// MaxListLimit hard-caps one page regardless of what the caller asks for.
	MaxListLimit = 200
)

// Cursor is the keyset position of the last row of the previous page.
type Cursor struct {
	At time.Time
	ID string
}

// Page selects one newest-first page. A nil Before starts at the newest row.
type Page struct {
	Limit  int
	Before *Cursor
}

// EffectiveLimit clamps Limit into [1, MaxListLimit], defaulting when unset.
func (p Page) EffectiveLimit() int {
	switch {
	case p.Limit <= 0:
		return DefaultListLimit
	case p.Limit > MaxListLimit:
		return MaxListLimit
	default:
		return p.Limit
	}
}

// Encode renders the cursor as an opaque URL-safe token.
func (c Cursor) Encode() string {
	raw := c.At.UTC().Format(time.RFC3339Nano) + "|" + c.ID
	return base64.RawURLEncoding.EncodeToString([]byte(raw))
}

// DecodeCursor parses a token produced by Cursor.Encode. Any malformed input is
// a validation error so callers can reject it with 400.
func DecodeCursor(token string) (Cursor, error) {
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return Cursor{}, fmt.Errorf("cursor: %w", ErrValidation)
	}
	ts, id, ok := strings.Cut(string(raw), "|")
	if !ok || id == "" {
		return Cursor{}, fmt.Errorf("cursor: %w", ErrValidation)
	}
	at, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return Cursor{}, fmt.Errorf("cursor: %w", ErrValidation)
	}
	if at.Year() < 2000 || at.Year() > 2200 || len(id) > 128 {
		return Cursor{}, fmt.Errorf("cursor: %w", ErrValidation)
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f {
			return Cursor{}, fmt.Errorf("cursor: %w", ErrValidation)
		}
	}
	return Cursor{At: at, ID: id}, nil
}

// After reports whether a row at (at, id) sorts strictly after the cursor in
// newest-first order, i.e. it belongs on the next page.
func (c Cursor) After(at time.Time, id string) bool {
	if at.Equal(c.At) {
		return id < c.ID
	}
	return at.Before(c.At)
}

// ConversationFilter narrows an owner's conversation listing. Zero values mean
// "no filter".
type ConversationFilter struct {
	PeerID string
	Status ConversationStatus
	// Since is inclusive and Until is exclusive, both on created_at.
	Since *time.Time
	Until *time.Time
	Page  Page
}

// DeliveryFilter narrows an owner's outbox listing. Deliveries are scoped to
// the owner through their target peer.
type DeliveryFilter struct {
	PeerID          string
	State           DeliveryState
	QuarantinedOnly bool
	// Since is inclusive and Until is exclusive, both on created_at.
	Since *time.Time
	Until *time.Time
	Page  Page
}

// AuditFilter narrows the audit trail. Since is inclusive, Until exclusive.
type AuditFilter struct {
	ActorID string
	// PeerID matches events where the peer is the actor OR the target.
	PeerID string
	Action string
	// Decision is "allow" or "deny"; Target matches the target id exactly.
	Decision string
	Target   string
	Since    *time.Time
	Until    *time.Time
	Page     Page
}

// ConversationCounts is a per-status conversation tally for one peer.
type ConversationCounts struct {
	ByStatus map[ConversationStatus]int
	Total    int
	// LastActivityAt is the newest conversation activity, nil if none.
	LastActivityAt *time.Time
}
