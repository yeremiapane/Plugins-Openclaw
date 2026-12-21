package api

import (
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
)

const (
	actionGovernanceSet = "governance.set"
	actionLinkPolicy    = "link.policy"
	// governanceBinding is the fixed resource a governance change is bound to.
	governanceBinding = "governance"
)

type setGovernanceRequest struct {
	ApprovedSkills       []string        `json:"approvedSkills"`
	ApprovedModels       []string        `json:"approvedModels"`
	AuditRetentionDays   int             `json:"auditRetentionDays"`
	MessageRetentionDays int             `json:"messageRetentionDays"`
	MaskExports          bool            `json:"maskExports"`
	Reason               string          `json:"reason"`
	LiveGuard            auth.GuardProof `json:"liveGuard"`
}

type setLinkPolicyRequest struct {
	Policy    domain.LinkPolicy `json:"policy"`
	Reason    string            `json:"reason"`
	LiveGuard auth.GuardProof   `json:"liveGuard"`
}

func (rt *Router) handleGetGovernance(w http.ResponseWriter, r *http.Request) {
	g, err := rt.governance.GetGovernance(r.Context(), sessionOwner(r))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, g)
}

func (rt *Router) handleSetGovernance(w http.ResponseWriter, r *http.Request) {
	var req setGovernanceRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	g, err := domain.Governance{
		ApprovedSkills: req.ApprovedSkills, ApprovedModels: req.ApprovedModels,
		AuditRetentionDays: req.AuditRetentionDays, MessageRetentionDays: req.MessageRetentionDays,
		MaskExports: req.MaskExports,
	}.Normalize()
	if err != nil {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionGovernanceSet, PairingID: GovernanceResource(g)}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	g.UpdatedAt = time.Now().UTC()
	if err := rt.governance.PutGovernance(r.Context(), owner, g); err != nil {
		writeError(w, err)
		return
	}
	rt.auditLink(r.Context(), owner, actionGovernanceSet, governanceBinding, "allow", map[string]string{
		"skills": itoa(len(g.ApprovedSkills)), "models": itoa(len(g.ApprovedModels)),
		"auditRetentionDays": itoa(g.AuditRetentionDays), "messageRetentionDays": itoa(g.MessageRetentionDays),
		"maskExports": boolStr(g.MaskExports),
	})
	writeJSON(w, http.StatusOK, g)
}

// handleGovernanceDrift lists every agent, the owner's and the peers', that
// uses a skill or model the policy does not approve.
func (rt *Router) handleGovernanceDrift(w http.ResponseWriter, r *http.Request) {
	owner := sessionOwner(r)
	g, err := rt.governance.GetGovernance(r.Context(), owner)
	if err != nil {
		writeError(w, err)
		return
	}
	items := []domain.DriftItem{}
	if rt.agents != nil && (len(g.ApprovedSkills) > 0 || len(g.ApprovedModels) > 0) {
		own, err := rt.agents.ListOwnerAgents(r.Context(), owner)
		if err != nil {
			writeError(w, err)
			return
		}
		items = append(items, g.Drift("owner", own)...)
		byPeer, err := rt.agents.ListPeerAgents(r.Context(), owner)
		if err != nil {
			writeError(w, err)
			return
		}
		ids := make([]string, 0, len(byPeer))
		for id := range byPeer {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		for _, id := range ids {
			items = append(items, g.Drift(id, byPeer[id])...)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"enforced": len(g.ApprovedSkills) > 0 || len(g.ApprovedModels) > 0, "drift": items})
}

func (rt *Router) handleSetLinkPolicy(w http.ResponseWriter, r *http.Request) {
	var req setLinkPolicyRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	id := r.PathValue("id")
	if !domain.ValidLinkID(id) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	pol, err := req.Policy.Normalize()
	if err != nil {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	if len(pol.AgentRules) > 0 {
		// Every rule must name one of the two peers of this link.
		links, err := rt.links.ListLinks(r.Context(), owner)
		if err != nil {
			writeError(w, err)
			return
		}
		var link *domain.PeerLink
		for i := range links {
			if links[i].ID == id {
				link = &links[i]
			}
		}
		if link == nil {
			writeProblem(w, http.StatusNotFound)
			return
		}
		for _, rule := range pol.AgentRules {
			if rule.Peer != link.PeerA && rule.Peer != link.PeerB {
				writeProblem(w, http.StatusBadRequest)
				return
			}
		}
	}
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionLinkPolicy, PairingID: LinkPolicyResource(id, pol)}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	saved, err := rt.links.SetLinkPolicy(r.Context(), owner, id, pol)
	if err != nil {
		writeError(w, err)
		return
	}
	raw, _ := json.Marshal(pol)
	rt.auditLink(r.Context(), owner, actionLinkPolicy, saved.ID, "allow", map[string]string{"policy": string(raw)})
	writeJSON(w, http.StatusOK, saved)
}

// maskAudit hides personal data in the free-form metadata of audit events when
// the owner turned masking on. Ids, actions and times stay readable.
func GovernanceResource(g domain.Governance) string {
	return ContentResource(
		strings.Join(g.ApprovedSkills, "\n"),
		strings.Join(g.ApprovedModels, "\n"),
		strconv.Itoa(g.AuditRetentionDays),
		strconv.Itoa(g.MessageRetentionDays),
		strconv.FormatBool(g.MaskExports),
	)
}

func LinkPolicyResource(id string, p domain.LinkPolicy) string {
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
	return ContentResource(id,
		strconv.Itoa(p.MaxQuestionBytes), strconv.Itoa(p.MaxMessagesPerHour), strconv.Itoa(p.MaxAttachmentBytes),
		strings.Join(p.AllowedMimeTypes, ","), hours, strings.Join(rules, ";"))
}

func maskAudit(rows []domain.AuditEvent) {
	for i := range rows {
		if len(rows[i].Metadata) == 0 {
			continue
		}
		var v any
		if json.Unmarshal(rows[i].Metadata, &v) != nil {
			continue
		}
		if out, err := json.Marshal(maskValue(v)); err == nil {
			rows[i].Metadata = out
		}
	}
}

func maskValue(v any) any {
	switch t := v.(type) {
	case string:
		return domain.Mask(t)
	case []any:
		for i := range t {
			t[i] = maskValue(t[i])
		}
		return t
	case map[string]any:
		for k, e := range t {
			t[k] = maskValue(e)
		}
		return t
	}
	return v
}

func itoa(n int) string { return strconv.Itoa(n) }

func boolStr(b bool) string { return strconv.FormatBool(b) }
