package api

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
)

const (
	actionSkillManage = "skill.manage"
	actionSkillExec   = "skill.exec"
)

// PeerWaker nudges a connected peer's live socket. It reports whether a
// nudge was sent; a peer that is offline simply keeps polling on its timer.
type PeerWaker interface {
	Wake(ctx context.Context, peerID string) bool
}

// SkillGuardResource binds a live-guard proof to the exact command, content
// included, so a captured proof cannot be replayed for different content. The
// dashboard computes the same value.
// ContentResource is the live-guard resource for a write: SHA-256 of the parts
// joined by newlines. The dashboard and the owner plugin compute the same value.
func ContentResource(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\n")))
	return hex.EncodeToString(sum[:])
}

func SkillGuardResource(peerID, agentID, op, skill, content string) string {
	return ContentResource(peerID, agentID, op, skill, content)
}

// SkillFinishResource binds an owner-side result to the exact command and body.
// The peer path does not use it; the peer signature already covers that body.
func SkillFinishResource(id string, ok bool, message, content string) string {
	flag := "false"
	if ok {
		flag = "true"
	}
	sum := sha256.Sum256([]byte(id + "\n" + flag + "\n" + message + "\n" + content))
	return "finish:" + id + ":" + hex.EncodeToString(sum[:])
}

type skillCommandRequest struct {
	PeerID    string          `json:"peerId"`
	AgentID   string          `json:"agentId"`
	Op        string          `json:"op"`
	Skill     string          `json:"skill"`
	Content   string          `json:"content"`
	LiveGuard auth.GuardProof `json:"liveGuard"`
}

func (rt *Router) auditSkill(r *http.Request, action, peerID, agentID, skill, decision string) {
	if rt.auditLog == nil {
		return
	}
	meta, _ := json.Marshal(map[string]string{"agentId": agentID, "peerId": peerID, "skill": skill})
	target := agentID
	_ = rt.auditLog.Append(r.Context(), domain.AuditEvent{
		ID: domain.NewID(domain.PrefixAudit), ActorID: sessionOwner(r), Action: action,
		TargetID: &target, Decision: decision, Metadata: meta, HappenedAt: time.Now().UTC(),
	})
}

// handleCreateSkillCommand queues one skill write/delete. The target agent
// must be in the directory, which supplies the runtime: the caller cannot
// pick one.
func (rt *Router) handleCreateSkillCommand(w http.ResponseWriter, r *http.Request) {
	var req skillCommandRequest
	if err := rt.decodeJSONLimited(w, r, &req, domain.MaxConfigRaw+(64<<10)); err != nil {
		writeError(w, err)
		return
	}
	if (req.Op != domain.SkillOpPut && req.Op != domain.SkillOpDelete && req.Op != domain.SkillOpGet && req.Op != domain.SkillOpInstall && req.Op != domain.SkillOpInspect && req.Op != domain.SkillOpConfigGet && req.Op != domain.SkillOpConfigPut && req.Op != domain.SkillOpConfigModels && req.Op != domain.SkillOpConfigRawGet && req.Op != domain.SkillOpConfigRawPut && req.Op != domain.SkillOpSecretKey && req.Op != domain.SkillOpModelInstall && req.Op != domain.SkillOpModelLogin && req.Op != domain.SkillOpAgentAdd && req.Op != domain.SkillOpAgentUpdate && req.Op != domain.SkillOpAgentDelete && req.Op != domain.SkillOpExtGet && req.Op != domain.SkillOpExtAct) || !domain.ValidSkillName(req.Skill) ||
		(req.PeerID != "" && !validID(req.PeerID)) || !domain.ValidAgentID(req.AgentID) && req.PeerID == "" {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	badContent := false
	switch req.Op {
	case domain.SkillOpPut:
		badContent = !domain.ValidSkillContent(req.Skill, req.Content)
	case domain.SkillOpInstall, domain.SkillOpInspect:
		badContent = !domain.ValidSkillSource(req.Content) // content carries the source URL
	case domain.SkillOpConfigPut:
		badContent = req.Skill != domain.SkillConfigName || !domain.ValidConfigPatch(req.Content)
	case domain.SkillOpModelInstall:
		badContent = req.Skill != domain.SkillConfigName || !domain.ValidModelInstall(req.Content)
	case domain.SkillOpModelLogin:
		badContent = req.Skill != domain.SkillConfigName || !domain.ValidConfigPatch(req.Content)
	case domain.SkillOpExtGet, domain.SkillOpExtAct:
		badContent = req.Skill != domain.SkillExtName || !domain.ValidConfigPatch(req.Content)
	case domain.SkillOpAgentAdd, domain.SkillOpAgentUpdate, domain.SkillOpAgentDelete:
		badContent = req.Skill != domain.SkillAgentName || !domain.ValidConfigPatch(req.Content)
	case domain.SkillOpConfigGet, domain.SkillOpConfigRawGet, domain.SkillOpSecretKey:
		badContent = req.Skill != domain.SkillConfigName || req.Content != ""
	case domain.SkillOpConfigModels:
		badContent = req.Skill != domain.SkillConfigName || (req.Content != "" && !domain.ValidConfigPatch(req.Content))
	case domain.SkillOpConfigRawPut:
		badContent = req.Skill != domain.SkillConfigName || !domain.ValidConfigRaw(req.Content)
	default:
		badContent = req.Content != ""
	}
	if badContent {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	if (req.Op == domain.SkillOpInstall || req.Op == domain.SkillOpInspect) && strings.HasPrefix(req.Content, domain.SkillSourcePackagePrefix) {
		// An uploaded package must exist, be unexpired and belong to the caller.
		if !rt.skillPackagesReady() || !rt.ownsSkillPackage(r.Context(), owner, req.Content) {
			writeProblem(w, http.StatusBadRequest)
			return
		}
	}
	runtime := ""
	if req.PeerID == "" {
		list, err := rt.agents.ListOwnerAgents(r.Context(), owner)
		if err != nil {
			writeError(w, err)
			return
		}
		for _, a := range list {
			if a.ID == req.AgentID {
				runtime = a.Runtime
			}
		}
	} else {
		peer, err := rt.peers.GetPeer(r.Context(), req.PeerID)
		if err != nil {
			writeError(w, err)
			return
		}
		if peer.OwnerID != owner || peer.Status != domain.PeerActive {
			writeProblem(w, http.StatusNotFound)
			return
		}
		all, err := rt.agents.ListPeerAgents(r.Context(), owner)
		if err != nil {
			writeError(w, err)
			return
		}
		for _, a := range all[req.PeerID] {
			if a.ID == req.AgentID {
				runtime = a.Runtime
			}
		}
	}
	if runtime == "" {
		writeProblem(w, http.StatusNotFound)
		return
	}
	resource := SkillGuardResource(req.PeerID, req.AgentID, req.Op, req.Skill, req.Content)
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionSkillManage, PairingID: resource}) {
		rt.auditSkill(r, "skill."+req.Op, req.PeerID, req.AgentID, req.Skill, "deny")
		writeProblem(w, http.StatusForbidden)
		return
	}
	now := time.Now().UTC()
	c := domain.SkillCommand{
		ID: domain.NewID(domain.PrefixSkillCmd), OwnerID: owner, PeerID: req.PeerID, AgentID: req.AgentID,
		Runtime: runtime, Op: req.Op, Skill: req.Skill, Content: req.Content, Status: domain.SkillPending,
		CreatedAt: now, UpdatedAt: now,
	}
	if err := rt.skillCmds.CreateSkillCommand(r.Context(), c); err != nil {
		writeError(w, err)
		return
	}
	rt.notifySkills(sessionOwner(r), skillCreated)
	if rt.waker != nil && req.PeerID != "" {
		wctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 2*time.Second)
		rt.waker.Wake(wctx, req.PeerID)
		cancel()
	}
	rt.auditSkill(r, "skill."+req.Op, req.PeerID, req.AgentID, req.Skill, "allow")
	writeJSON(w, http.StatusOK, map[string]string{"status": "queued", "id": c.ID})
}

func (rt *Router) handleListSkillCommands(w http.ResponseWriter, r *http.Request) {
	list, err := rt.skillCmds.ListSkillCommands(r.Context(), sessionOwner(r), 50)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"commands": list})
}

type skillResultRequest struct {
	OK        bool            `json:"ok"`
	Message   string          `json:"message"`
	Content   string          `json:"content"`
	LiveGuard auth.GuardProof `json:"liveGuard"`
}

func clipMessage(s string) string {
	if len(s) > 300 {
		return s[:300]
	}
	return s
}

func (rt *Router) claimSkills(w http.ResponseWriter, r *http.Request, owner, peer string) {
	runtime := r.URL.Query().Get("runtime")
	if !domain.ValidRuntime(runtime) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	list, err := rt.skillCmds.ClaimSkillCommands(r.Context(), owner, peer, runtime, time.Now().UTC())
	if err != nil {
		writeError(w, err)
		return
	}
	resp := map[string]any{"commands": list, "maxReadBytes": rt.skillReadMax(), "writeEnabled": rt.skillWriteEnabled()}
	// Only a peer on a live socket is woken, so only it may poll slowly. The
	// owner-side executors (OpenClaw, the host watcher) have no socket and keep
	// their own short interval.
	if peer != "" {
		resp["pollSeconds"] = rt.skillPollSeconds()
		// The owner's autostart switch (default on): the peer installs or removes its own OS service to match.
		if p, perr := rt.peers.GetPeer(r.Context(), peer); perr == nil {
			resp["autostart"] = !p.AutostartOff
		}
	}
	if len(list) > 0 {
		rt.notifySkills(owner, skillChanged)
	}
	writeJSON(w, http.StatusOK, resp)
}

func (rt *Router) finishSkill(w http.ResponseWriter, r *http.Request, owner, peer string) {
	var req skillResultRequest
	if err := rt.decodeJSONLimited(w, r, &req, 2*domain.MaxConfigRaw); err != nil {
		writeError(w, err)
		return
	}
	id := r.PathValue("id")
	if !validID(id) || len(req.Content) > max(rt.skillReadMax(), domain.MaxConfigRaw) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	if peer == "" {
		token := auth.EncodeGuardToken(req.LiveGuard)
		resource := SkillFinishResource(id, req.OK, req.Message, req.Content)
		if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionSkillExec, PairingID: resource}) {
			writeProblem(w, http.StatusForbidden)
			return
		}
	}
	ok, err := rt.skillCmds.FinishSkillCommand(r.Context(), owner, peer, id, req.OK, clipMessage(req.Message), req.Content, time.Now().UTC())
	if err != nil {
		writeError(w, err)
		return
	}
	if !ok {
		writeProblem(w, http.StatusNotFound)
		return
	}
	rt.notifySkills(owner, skillChanged)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (rt *Router) handleOwnerClaimSkillCommands(w http.ResponseWriter, r *http.Request) {
	runtime := r.URL.Query().Get("runtime")
	if !domain.ValidRuntime(runtime) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	// The long-lived bearer travels on the public edge. Claiming returns command
	// bodies, so the owner key must sign this exact runtime.
	token := strings.TrimSpace(r.Header.Get(headerLiveGuardProof))
	if !rt.guard.VerifyLiveGuard(r.Context(), sessionOwner(r), token, enrollment.GuardBinding{Action: actionSkillExec, PairingID: "claim:" + runtime}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	rt.claimSkills(w, r, sessionOwner(r), "")
}

func (rt *Router) handleOwnerSkillResult(w http.ResponseWriter, r *http.Request) {
	rt.finishSkill(w, r, sessionOwner(r), "")
}

// peerOwner resolves the authenticated peer and the owner it belongs to.
func (rt *Router) peerOwner(w http.ResponseWriter, r *http.Request) (peerID, owner string, ok bool) {
	peerID, err := rt.authenticatePeer(w, r)
	if err != nil {
		writeProblem(w, http.StatusUnauthorized)
		return "", "", false
	}
	peer, err := rt.peers.GetPeer(r.Context(), peerID)
	if err != nil {
		writeError(w, err)
		return "", "", false
	}
	return peerID, peer.OwnerID, true
}

func (rt *Router) handlePeerClaimSkillCommands(w http.ResponseWriter, r *http.Request) {
	if peerID, owner, ok := rt.peerOwner(w, r); ok {
		rt.claimSkills(w, r, owner, peerID)
	}
}

func (rt *Router) handlePeerSkillResult(w http.ResponseWriter, r *http.Request) {
	if peerID, owner, ok := rt.peerOwner(w, r); ok {
		rt.finishSkill(w, r, owner, peerID)
	}
}
