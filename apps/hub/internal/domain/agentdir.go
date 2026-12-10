package domain

import (
	"context"
	"regexp"
	"strings"
)

// AgentInfo is a display record for one agent reported by a plugin.
type AgentInfo struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

const (
	MaxReportedAgents = 50
	maxAgentNameLen   = 80
	maxAgentDescLen   = 240
	maxPeerAgentIDLen = 80
)

// Peer-side ids come from foreign systems (e.g. an A2A card name), so they are
// looser than owner agent ids but still restricted to printable id characters.
var peerAgentIDRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$`)

// NormalizeAgents validates and trims a reported list. ownerSide uses the strict
// binding id rule so a reported id can always be used to draw a binding.
func NormalizeAgents(in []AgentInfo, ownerSide bool) ([]AgentInfo, bool) {
	if len(in) > MaxReportedAgents {
		return nil, false
	}
	seen := map[string]bool{}
	out := make([]AgentInfo, 0, len(in))
	for _, a := range in {
		a.ID = strings.TrimSpace(a.ID)
		a.Name = strings.TrimSpace(a.Name)
		a.Description = strings.TrimSpace(a.Description)
		if ownerSide {
			a.ID = strings.ToLower(a.ID)
			if !ValidAgentID(a.ID) {
				return nil, false
			}
		} else if !peerAgentIDRe.MatchString(a.ID) {
			return nil, false
		}
		if len(a.Name) > maxAgentNameLen || len(a.Description) > maxAgentDescLen {
			return nil, false
		}
		if seen[a.ID] {
			continue
		}
		seen[a.ID] = true
		out = append(out, a)
	}
	return out, true
}

// AgentDirRepo stores plugin-reported agent lists.
type AgentDirRepo interface {
	ReplaceOwnerAgents(ctx context.Context, ownerID string, agents []AgentInfo) error
	ReplacePeerAgents(ctx context.Context, peerID string, agents []AgentInfo) error
	ListOwnerAgents(ctx context.Context, ownerID string) ([]AgentInfo, error)
	// ListPeerAgents returns peerID -> agents for every peer of the owner.
	ListPeerAgents(ctx context.Context, ownerID string) (map[string][]AgentInfo, error)
}
