package domain

import (
	"context"
	"regexp"
	"time"
)

// Binding wires one owner-side agent to one peer.
type Binding struct {
	ID        string    `json:"id"`
	OwnerID   string    `json:"ownerId"`
	AgentID   string    `json:"agentId"`
	PeerID    string    `json:"peerId"`
	CreatedAt time.Time `json:"createdAt"`
}

var agentIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

// ValidAgentID reports whether s is an acceptable agent identifier.
func ValidAgentID(s string) bool { return agentIDRe.MatchString(s) }

// BindingRepo stores agent->peer bindings.
type BindingRepo interface {
	// PutBinding is idempotent on (owner, agent, peer).
	PutBinding(ctx context.Context, b Binding) error
	// DeleteBinding reports whether a row was removed.
	DeleteBinding(ctx context.Context, ownerID, agentID, peerID string) (bool, error)
	ListBindings(ctx context.Context, ownerID string) ([]Binding, error)
	HasBinding(ctx context.Context, ownerID, agentID, peerID string) (bool, error)
}
