package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/openclaw/superlink/hub/internal/admincfg"
	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
)

const (
	actionAdminPolicy = "admin.policy"
	actionAdminEdge   = "admin.edge"
)

// dashboardUserRe matches the dashboard's own username alphabet.
var dashboardUserRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,31}$`)

func policyResource(p admincfg.Policy) string {
	return ContentResource(
		p.LogLevel, p.LogFormat,
		p.InviteTTL, p.PairingTTL, p.EnrollChallengeTTL, p.EnrollGrantTTL,
		p.ConversationIdleTTL, p.ClarificationTimeout, p.TurnTimeout,
		strconv.Itoa(p.MaxMessageBytes), strconv.Itoa(p.MaxMessageBodyBytes),
		strconv.FormatFloat(p.PeerQPS, 'f', -1, 64),
		strconv.Itoa(p.PeerBurst), strconv.Itoa(p.PeerMaxConcurrentTurns), strconv.Itoa(p.PeerDailyRequestCap),
		p.DeliveryRetryBaseBackoff, p.DeliveryRetryMaxBackoff, strconv.Itoa(p.DeliveryMaxAttempts), p.DeliveryAckTimeout,
		p.WSSReadTimeout, p.WSSWriteTimeout, p.WSSPingInterval, p.WSSHandshakeTimeout,
		strconv.Itoa(p.WSSMaxConnections), strconv.Itoa(p.WSSMaxConnPerIP),
		strconv.FormatFloat(p.WSSAcceptQPS, 'f', -1, 64), strconv.Itoa(p.WSSAcceptBurst),
		p.OwnerLiveGuardTTL,
		strconv.Itoa(p.SkillMaxReadBytes), p.SkillPollFallback, p.BindingsMode, p.SkillWrite,
	)
}

func dashboardUser(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" || dashboardUserRe.MatchString(raw) {
		return raw, true
	}
	return "", false
}

type policyRequest struct {
	admincfg.Policy
	DashboardUser string          `json:"dashboardUser"`
	LiveGuard     auth.GuardProof `json:"liveGuard"`
}

type edgeRequest struct {
	Mode          string          `json:"mode"`
	Domain        string          `json:"domain"`
	Token         string          `json:"token"`
	DashboardUser string          `json:"dashboardUser"`
	LiveGuard     auth.GuardProof `json:"liveGuard"`
}

func (ar *adminRouter) handlePutPolicy(w http.ResponseWriter, r *http.Request) {
	if ar.deps.Settings == nil {
		writeProblem(w, http.StatusNotFound)
		return
	}
	var req policyRequest
	if err := ar.decodeJSON(w, r, &req); err != nil {
		ar.auditDeny(r, actionAdminPolicy, "request", "")
		writeError(w, err)
		return
	}
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !ar.guard.VerifyLiveGuard(r.Context(), sessionOwner(r), token, enrollment.GuardBinding{Action: actionAdminPolicy, PairingID: policyResource(req.Policy)}) {
		ar.auditDeny(r, actionAdminPolicy, "live-guard", req.DashboardUser)
		writeProblem(w, http.StatusForbidden)
		return
	}
	user, ok := dashboardUser(req.DashboardUser)
	if !ok {
		ar.auditDeny(r, actionAdminPolicy, "dashboardUser is not a dashboard username", "")
		writeSettingsError(w, &admincfg.Reject{Reason: "dashboardUser is not a dashboard username"})
		return
	}
	if err := ar.deps.Settings.UpdatePolicy(r.Context(), sessionOwner(r), user, req.Policy); err != nil {
		var rej *admincfg.Reject
		if errors.As(err, &rej) {
			ar.auditDeny(r, actionAdminPolicy, rej.Reason, user)
		}
		writeSettingsError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (ar *adminRouter) handlePutEdge(w http.ResponseWriter, r *http.Request) {
	if ar.deps.Settings == nil {
		writeProblem(w, http.StatusNotFound)
		return
	}
	var req edgeRequest
	if err := ar.decodeJSON(w, r, &req); err != nil {
		ar.auditDeny(r, actionAdminEdge, "request", "")
		writeError(w, err)
		return
	}
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !ar.guard.VerifyLiveGuard(r.Context(), sessionOwner(r), token, enrollment.GuardBinding{Action: actionAdminEdge, PairingID: ContentResource(req.Mode, req.Domain, req.Token)}) {
		ar.auditDeny(r, actionAdminEdge, "live-guard", req.DashboardUser)
		writeProblem(w, http.StatusForbidden)
		return
	}
	user, ok := dashboardUser(req.DashboardUser)
	if !ok {
		ar.auditDeny(r, actionAdminEdge, "dashboardUser is not a dashboard username", "")
		writeSettingsError(w, &admincfg.Reject{Reason: "dashboardUser is not a dashboard username"})
		return
	}
	err := ar.deps.Settings.UpdateEdge(r.Context(), sessionOwner(r), user, admincfg.EdgeInput{
		Mode: req.Mode, Domain: req.Domain, Token: req.Token,
	})
	if err != nil {
		var rej *admincfg.Reject
		if errors.As(err, &rej) {
			ar.auditDeny(r, actionAdminEdge, rej.Reason, user)
		}
		writeSettingsError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":   "pending",
		"peerNote": admincfg.PeerNote,
	})
}

func (ar *adminRouter) auditDeny(r *http.Request, action, reason, user string) {
	if ar.deps.AuditWrite == nil {
		return
	}
	reason = strings.TrimSpace(reason)
	if len(reason) > 200 {
		reason = reason[:200]
	}
	meta := map[string]any{"reason": reason}
	actor := sessionOwner(r)
	user = strings.TrimSpace(user)
	if dashboardUserRe.MatchString(user) {
		meta["dashboardUser"] = user
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		return
	}
	target := action
	if err := ar.deps.AuditWrite.Append(r.Context(), domain.AuditEvent{
		ID: domain.NewID(domain.PrefixAudit), ActorID: actor, Action: action,
		TargetID: &target, Decision: "deny", Metadata: raw, HappenedAt: time.Now().UTC(),
	}); err != nil {
		return
	}
}

func writeSettingsError(w http.ResponseWriter, err error) {
	var rej *admincfg.Reject
	if errors.As(err, &rej) {
		w.Header().Set("Content-Type", "application/problem+json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(problem{Status: http.StatusBadRequest, Title: rej.Error()})
		return
	}
	writeProblem(w, http.StatusInternalServerError)
}
