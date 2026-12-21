package main

import (
	"net/http"
	"sort"
	"strconv"
	"strings"
)

const (
	linkPolicyAction    = "link.policy"
	governanceSetAction = "governance.set"
	// governanceBinding must equal the Hub's governanceBinding.
	governanceBinding = "governance"
)

type activeHoursBody struct {
	Start    string `json:"start"`
	End      string `json:"end"`
	Timezone string `json:"timezone"`
	Days     []int  `json:"days,omitempty"`
}

// agentRuleBody names one agent pair a link allows: an agent of the asking peer
// and the agent it may ask on the other peer ("*" = any).
type agentRuleBody struct {
	Peer string `json:"peer"`
	From string `json:"from"`
	To   string `json:"to"`
}

type linkPolicyBody struct {
	MaxQuestionBytes   int              `json:"maxQuestionBytes"`
	MaxMessagesPerHour int              `json:"maxMessagesPerHour"`
	MaxAttachmentBytes int              `json:"maxAttachmentBytes"`
	AllowedMimeTypes   []string         `json:"allowedMimeTypes"`
	ActiveHours        *activeHoursBody `json:"activeHours,omitempty"`
	AgentRules         []agentRuleBody  `json:"agentRules,omitempty"`
}

type linkPolicyRequest struct {
	Policy linkPolicyBody `json:"policy"`
}

type governanceRequest struct {
	ApprovedSkills       []string `json:"approvedSkills"`
	ApprovedModels       []string `json:"approvedModels"`
	AuditRetentionDays   int      `json:"auditRetentionDays"`
	MessageRetentionDays int      `json:"messageRetentionDays"`
	MaskExports          bool     `json:"maskExports"`
}

func governanceResource(req governanceRequest) string {
	skills := append([]string(nil), req.ApprovedSkills...)
	models := append([]string(nil), req.ApprovedModels...)
	sort.Strings(skills)
	sort.Strings(models)
	return contentResource(strings.Join(skills, "\n"), strings.Join(models, "\n"), strconv.Itoa(req.AuditRetentionDays), strconv.Itoa(req.MessageRetentionDays), strconv.FormatBool(req.MaskExports))
}

func linkPolicyResource(id string, p linkPolicyBody) string {
	hours := ""
	if h := p.ActiveHours; h != nil {
		days := make([]string, len(h.Days))
		for i, d := range h.Days {
			days[i] = strconv.Itoa(d)
		}
		hours = h.Start + "|" + h.End + "|" + h.Timezone + "|" + strings.Join(days, ",")
	}
	rules := make([]string, len(p.AgentRules))
	for i, r := range p.AgentRules {
		rules[i] = r.Peer + "|" + r.From + "|" + r.To
	}
	return contentResource(id, strconv.Itoa(p.MaxQuestionBytes), strconv.Itoa(p.MaxMessagesPerHour), strconv.Itoa(p.MaxAttachmentBytes), strings.Join(p.AllowedMimeTypes, ","), hours, strings.Join(rules, ";"))
}

func (s *server) handleLinkPolicy(w http.ResponseWriter, r *http.Request) {
	hold := s.openWrite(w, r)
	if hold == nil {
		return
	}
	defer hold.refund()
	id := r.PathValue("id")
	if !idRe.MatchString(id) {
		problem(w, http.StatusBadRequest, "invalid link id")
		return
	}
	var req linkPolicyRequest
	if !decodeWriteBody(w, r, &req) {
		return
	}
	if req.Policy.AllowedMimeTypes == nil {
		req.Policy.AllowedMimeTypes = []string{}
	}
	if len(req.Policy.AgentRules) > 100 {
		problem(w, http.StatusBadRequest, "too many agent rules")
		return
	}
	for _, rule := range req.Policy.AgentRules {
		if len(rule.Peer) > 80 || len(rule.From) > 80 || len(rule.To) > 80 {
			problem(w, http.StatusBadRequest, "agent rule too long")
			return
		}
	}
	if len(req.Policy.AllowedMimeTypes) > 20 || (req.Policy.ActiveHours != nil && len(req.Policy.ActiveHours.Days) > 7) {
		problem(w, http.StatusBadRequest, "too many entries")
		return
	}
	// The Hub validates the values; here only the shape and size are bounded.
	hold.keep()
	s.relaySigned(w, r, linkPolicyAction, linkPolicyResource(id, req.Policy), "/v1/links/"+id+"/policy", map[string]any{"policy": req.Policy}, id)
}

func (s *server) handleGovernanceSet(w http.ResponseWriter, r *http.Request) {
	hold := s.openWrite(w, r)
	if hold == nil {
		return
	}
	defer hold.refund()
	var req governanceRequest
	if !decodeWriteBody(w, r, &req) {
		return
	}
	if len(req.ApprovedSkills) > 200 || len(req.ApprovedModels) > 200 {
		problem(w, http.StatusBadRequest, "too many entries")
		return
	}
	for _, list := range [][]string{req.ApprovedSkills, req.ApprovedModels} {
		for _, v := range list {
			if len(v) > 120 || strings.ContainsAny(v, "\r\n\t") {
				problem(w, http.StatusBadRequest, "invalid name")
				return
			}
		}
	}
	if req.ApprovedSkills == nil {
		req.ApprovedSkills = []string{}
	}
	if req.ApprovedModels == nil {
		req.ApprovedModels = []string{}
	}
	hold.keep()
	s.relaySigned(w, r, governanceSetAction, governanceResource(req), "/v1/governance", map[string]any{
		"approvedSkills": req.ApprovedSkills, "approvedModels": req.ApprovedModels,
		"auditRetentionDays": req.AuditRetentionDays, "messageRetentionDays": req.MessageRetentionDays,
		"maskExports": req.MaskExports,
	}, governanceBinding)
}
