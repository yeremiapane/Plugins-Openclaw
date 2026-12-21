package domain

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"time"
)

// LinkDirection says who may start a conversation on a link, relative to the
// canonical order of its two peers (PeerA < PeerB).
type LinkDirection string

const (
	LinkAToB LinkDirection = "a_to_b"
	LinkBToA LinkDirection = "b_to_a"
	LinkBoth LinkDirection = "both"
)

// ValidLinkDirection reports whether d is one of the three allowed values.
func ValidLinkDirection(d LinkDirection) bool {
	return d == LinkAToB || d == LinkBToA || d == LinkBoth
}

// PeerLink lets two peers of one owner talk through the Hub. It is flow
// control only: it never grants write, update or config rights.
type PeerLink struct {
	ID        string        `json:"id"`
	PeerA     string        `json:"peerA"`
	PeerB     string        `json:"peerB"`
	Direction LinkDirection `json:"direction"`
	// Policy limits how the link is used. The zero value limits nothing.
	Policy    LinkPolicy `json:"policy"`
	CreatedAt time.Time  `json:"createdAt"`
	UpdatedAt time.Time  `json:"updatedAt"`
}

// LinkConversation records that a conversation was started by a peer.
type LinkConversation struct {
	ConversationID string `json:"conversationId"`
	LinkID         string `json:"linkId"`
	FromPeerID     string `json:"fromPeerId"`
	ToPeerID       string `json:"toPeerId"`
	// FromAgent and ToAgent are the agents the asker named (empty: none). They
	// are re-checked against the link's agent rules on every later message.
	FromAgent string    `json:"fromAgent,omitempty"`
	ToAgent   string    `json:"toAgent,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// NewPeerLink builds a link from two peers in any order. Direction is given
// relative to (x, y): LinkAToB means x may start. The result is canonical.
func NewPeerLink(ownerID, x, y string, dir LinkDirection, now time.Time) (PeerLink, bool) {
	if x == "" || y == "" || x == y || !ValidLinkDirection(dir) {
		return PeerLink{}, false
	}
	a, b := x, y
	if a > b {
		a, b = y, x
		switch dir {
		case LinkAToB:
			dir = LinkBToA
		case LinkBToA:
			dir = LinkAToB
		}
	}
	sum := sha256.Sum256([]byte(ownerID + "\x00" + a + "\x00" + b))
	return PeerLink{ID: "lnk_" + hex.EncodeToString(sum[:])[:24], PeerA: a, PeerB: b, Direction: dir, CreatedAt: now, UpdatedAt: now}, true
}

// ValidLinkID reports whether s has the shape NewPeerLink produces.
func ValidLinkID(s string) bool {
	if len(s) != 4+24 || s[:4] != "lnk_" {
		return false
	}
	for _, c := range s[4:] {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// Allows reports whether `from` may start a conversation with `to` on this link.
func (l PeerLink) Allows(from, to string) bool {
	switch {
	case from == l.PeerA && to == l.PeerB:
		return l.Direction == LinkAToB || l.Direction == LinkBoth
	case from == l.PeerB && to == l.PeerA:
		return l.Direction == LinkBToA || l.Direction == LinkBoth
	}
	return false
}

// Other returns the peer on the far side of the link from p ("" if p is not on it).
func (l PeerLink) Other(p string) string {
	switch p {
	case l.PeerA:
		return l.PeerB
	case l.PeerB:
		return l.PeerA
	}
	return ""
}

// LinkRepo stores peer links and the conversations peers started through them.
type LinkRepo interface {
	// SetLinkPolicy replaces the policy of one link, or returns ErrNotFound.
	SetLinkPolicy(ctx context.Context, ownerID, id string, p LinkPolicy) (PeerLink, error)
	// PutLink inserts the link or changes the direction of the existing one for the pair; it keeps the policy.
	PutLink(ctx context.Context, ownerID string, l PeerLink) (PeerLink, error)
	// GetLinkBetween returns the link between two peers in either order, or ErrNotFound.
	GetLinkBetween(ctx context.Context, ownerID, x, y string) (PeerLink, error)
	ListLinks(ctx context.Context, ownerID string) ([]PeerLink, error)
	// ListLinksForPeer returns the links the peer is on.
	ListLinksForPeer(ctx context.Context, ownerID, peerID string) ([]PeerLink, error)
	// DeleteLink reports whether a row was removed.
	DeleteLink(ctx context.Context, ownerID, id string) (PeerLink, bool, error)
	PutLinkConversation(ctx context.Context, ownerID string, lc LinkConversation) error
	GetLinkConversation(ctx context.Context, ownerID, conversationID string) (LinkConversation, error)
	// ListLinkConversations returns the conversations the given peer started, newest first.
	ListLinkConversations(ctx context.Context, ownerID string, fromPeerID string, limit int) ([]LinkConversation, error)
}
