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
	// Runtime is the system the agent lives in (openclaw, hermes, claude, codex).
	Runtime string `json:"runtime,omitempty"`
	// Model is the model the agent runs on, as the plugin read it from its config.
	Model  string      `json:"model,omitempty"`
	Skills []SkillInfo `json:"skills,omitempty"`
}

// SkillInfo is the name and one-line description of a skill. Never its body.
type SkillInfo struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

const (
	MaxReportedAgents = 50
	maxAgentNameLen   = 80
	maxAgentDescLen   = 240
	maxPeerAgentIDLen = 80
	MaxSkillsPerAgent = 100
	maxSkillNameLen   = 80
	maxSkillDescLen   = 200
	maxModelLen       = 120
)

// Runtimes an inventory may be attributed to.
var validRuntimes = map[string]bool{"openclaw": true, "hermes": true, "claude": true, "codex": true}

// ValidRuntime reports whether s names a known runtime ("" is not valid here).
func ValidRuntime(s string) bool { return validRuntimes[s] }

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
		a.Model = strings.TrimSpace(a.Model)
		if len(a.Model) > maxModelLen || (a.Model != "" && !governanceItemRe.MatchString(a.Model)) {
			a.Model = "" // an odd model string must not hide the agent itself
		}
		if len(a.Skills) > MaxSkillsPerAgent {
			return nil, false
		}
		skills := make([]SkillInfo, 0, len(a.Skills))
		for _, sk := range a.Skills {
			sk.Name = strings.TrimSpace(sk.Name)
			sk.Description = strings.TrimSpace(sk.Description)
			if sk.Name == "" || len(sk.Name) > maxSkillNameLen || len(sk.Description) > maxSkillDescLen {
				return nil, false
			}
			skills = append(skills, sk)
		}
		a.Skills = skills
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
	// ReplaceOwnerAgents swaps only the rows of one runtime, so each runtime's
	// reporter can refresh its own agents without erasing the others.
	ReplaceOwnerAgents(ctx context.Context, ownerID, runtime string, agents []AgentInfo) error
	ReplacePeerAgents(ctx context.Context, peerID string, agents []AgentInfo) error
	ListOwnerAgents(ctx context.Context, ownerID string) ([]AgentInfo, error)
	// ListPeerAgents returns peerID -> agents for every peer of the owner.
	ListPeerAgents(ctx context.Context, ownerID string) (map[string][]AgentInfo, error)
}
