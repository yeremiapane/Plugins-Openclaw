package domain

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

// LinkPolicy narrows what one peer link may carry. It only ever tightens: the
// Hub's own limits (message size, attachment size) still apply on top.
type LinkPolicy struct {
	// MaxQuestionBytes caps one question or follow-up (0 = the Hub default).
	MaxQuestionBytes int `json:"maxQuestionBytes"`
	// MaxMessagesPerHour caps questions plus follow-ups over a sliding hour (0 = no cap).
	MaxMessagesPerHour int `json:"maxMessagesPerHour"`
	// MaxAttachmentBytes caps each file (0 = the Hub default).
	MaxAttachmentBytes int `json:"maxAttachmentBytes"`
	// AllowedMimeTypes lists the file types that may cross; "image/*" matches a family.
	// Empty allows every type.
	AllowedMimeTypes []string `json:"allowedMimeTypes"`
	// ActiveHours restricts when new questions may start. Nil means always.
	ActiveHours *ActiveHours `json:"activeHours,omitempty"`
	// AgentRules narrow the link to named agents. Empty means every agent of
	// the two peers may talk (the whole peer is linked). Once there is one rule,
	// only the pairs listed here may talk.
	AgentRules []AgentRule `json:"agentRules,omitempty"`
}

// AgentRule lets one agent of Peer start a conversation with one agent of the
// peer on the other end of the link. From and To are agent ids as the peers
// report them, or AnyAgent for every agent (and for a message that names none).
type AgentRule struct {
	Peer string `json:"peer"` // the asking peer
	From string `json:"from"` // the asking agent on Peer
	To   string `json:"to"`   // the answering agent on the other peer
}

// AnyAgent in an AgentRule matches every agent of that peer.
const AnyAgent = "*"

const maxAgentRules = 100

// ValidAgentRef reports whether s is a plausible agent id (not the wildcard).
func ValidAgentRef(s string) bool { return peerAgentIDRe.MatchString(s) }

func validRuleAgent(s string) bool { return s == AnyAgent || ValidAgentRef(s) }

// ActiveHours is a daily window in a named time zone. Start after End means
// the window runs over midnight.
type ActiveHours struct {
	Start    string `json:"start"` // HH:MM
	End      string `json:"end"`   // HH:MM
	Timezone string `json:"timezone"`
	// Days lists the weekdays (0 = Sunday .. 6 = Saturday) the window applies to.
	// Empty means every day.
	Days []int `json:"days,omitempty"`
}

const (
	maxPolicyMimeTypes = 20
	maxPolicyBytes     = 1 << 30
)

var (
	hhmmRe    = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)
	policyMim = regexp.MustCompile(`^[a-z0-9][a-z0-9!#$&^_.+-]*/(\*|[a-z0-9][a-z0-9!#$&^_.+-]*)$`)
)

func minutesOf(hhmm string) int {
	var h, m int
	fmt.Sscanf(hhmm, "%d:%d", &h, &m)
	return h*60 + m
}

// Normalize validates the policy and returns its stored form.
func (p LinkPolicy) Normalize() (LinkPolicy, error) {
	for name, v := range map[string]int{"maxQuestionBytes": p.MaxQuestionBytes, "maxMessagesPerHour": p.MaxMessagesPerHour, "maxAttachmentBytes": p.MaxAttachmentBytes} {
		if v < 0 || v > maxPolicyBytes {
			return p, fmt.Errorf("%s is out of range", name)
		}
	}
	if p.MaxQuestionBytes != 0 && p.MaxQuestionBytes < 64 {
		return p, fmt.Errorf("maxQuestionBytes must be at least 64")
	}
	seen := map[string]bool{}
	types := []string{}
	for _, t := range p.AllowedMimeTypes {
		t = strings.ToLower(strings.TrimSpace(t))
		if t == "" {
			continue
		}
		if !policyMim.MatchString(t) || len(t) > 100 {
			return p, fmt.Errorf("invalid file type %q", t)
		}
		if !seen[t] {
			seen[t] = true
			types = append(types, t)
		}
	}
	if len(types) > maxPolicyMimeTypes {
		return p, fmt.Errorf("too many file types")
	}
	p.AllowedMimeTypes = types
	rules, err := normalizeAgentRules(p.AgentRules)
	if err != nil {
		return p, err
	}
	p.AgentRules = rules
	if h := p.ActiveHours; h != nil {
		if !hhmmRe.MatchString(h.Start) || !hhmmRe.MatchString(h.End) || h.Start == h.End {
			return p, fmt.Errorf("activeHours needs a start and an end as HH:MM that differ")
		}
		if _, err := time.LoadLocation(h.Timezone); err != nil || h.Timezone == "" {
			return p, fmt.Errorf("unknown time zone %q", h.Timezone)
		}
		days := map[int]bool{}
		for _, d := range h.Days {
			if d < 0 || d > 6 {
				return p, fmt.Errorf("days are 0 (Sunday) to 6 (Saturday)")
			}
			days[d] = true
		}
		h.Days = h.Days[:0:0]
		for d := 0; d <= 6; d++ {
			if days[d] {
				h.Days = append(h.Days, d)
			}
		}
		if len(h.Days) == 7 {
			h.Days = nil
		}
	}
	return p, nil
}

func normalizeAgentRules(in []AgentRule) ([]AgentRule, error) {
	if len(in) > maxAgentRules {
		return nil, fmt.Errorf("too many agent rules")
	}
	seen := map[AgentRule]bool{}
	var out []AgentRule
	for _, r := range in {
		r.Peer, r.From, r.To = strings.TrimSpace(r.Peer), strings.TrimSpace(r.From), strings.TrimSpace(r.To)
		if r.Peer == "" || len(r.Peer) > 80 {
			return nil, fmt.Errorf("an agent rule needs the asking peer")
		}
		if !validRuleAgent(r.From) || !validRuleAgent(r.To) {
			return nil, fmt.Errorf("an agent rule needs agent ids, or * for any")
		}
		if !seen[r] {
			seen[r] = true
			out = append(out, r)
		}
	}
	return out, nil
}

// IsZero reports whether the policy limits nothing.
func (p LinkPolicy) IsZero() bool {
	return p.MaxQuestionBytes == 0 && p.MaxMessagesPerHour == 0 && p.MaxAttachmentBytes == 0 && len(p.AllowedMimeTypes) == 0 && p.ActiveHours == nil && len(p.AgentRules) == 0
}

// RequiresReportedFrom reports whether a non-empty fromAgent must be an agent
// this peer has published. A wildcard From does not name one agent.
func (p LinkPolicy) RequiresReportedFrom(asker string) bool {
	for _, r := range p.AgentRules {
		if r.Peer == asker && r.From != AnyAgent {
			return true
		}
	}
	return false
}

// AllowsAgents reports whether the agent fromAgent of peer asker may talk to
// toAgent on the other peer. With no rules every pair is allowed. An empty
// agent name (the message named none) only matches a rule that says AnyAgent.
func (p LinkPolicy) AllowsAgents(asker, fromAgent, toAgent string) bool {
	if len(p.AgentRules) == 0 {
		return true
	}
	for _, r := range p.AgentRules {
		if r.Peer == asker && (r.From == AnyAgent || r.From == fromAgent) && (r.To == AnyAgent || r.To == toAgent) {
			return true
		}
	}
	return false
}

// ActiveAt reports whether a new question may start at t.
func (p LinkPolicy) ActiveAt(t time.Time) bool {
	h := p.ActiveHours
	if h == nil {
		return true
	}
	loc, err := time.LoadLocation(h.Timezone)
	if err != nil {
		return false // an unreadable window fails closed
	}
	local := t.In(loc)
	now := local.Hour()*60 + local.Minute()
	start, end := minutesOf(h.Start), minutesOf(h.End)
	inWindow, day := false, int(local.Weekday())
	if start < end {
		inWindow = now >= start && now < end
	} else { // over midnight: the evening part belongs to the day it started on
		switch {
		case now >= start:
			inWindow = true
		case now < end:
			inWindow = true
			day = (day + 6) % 7
		}
	}
	if !inWindow {
		return false
	}
	if len(h.Days) == 0 {
		return true
	}
	for _, d := range h.Days {
		if d == day {
			return true
		}
	}
	return false
}

// AllowsMime reports whether a file of this type may cross the link.
func (p LinkPolicy) AllowsMime(mime string) bool {
	if len(p.AllowedMimeTypes) == 0 {
		return true
	}
	m := strings.ToLower(strings.TrimSpace(strings.SplitN(mime, ";", 2)[0]))
	for _, a := range p.AllowedMimeTypes {
		if a == m {
			return true
		}
		if strings.HasSuffix(a, "/*") && strings.HasPrefix(m, a[:len(a)-1]) {
			return true
		}
	}
	return false
}
