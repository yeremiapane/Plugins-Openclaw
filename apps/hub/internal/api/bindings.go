package api

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
)

const (
	actionBindingSet    = "binding.set"
	actionBindingRemove = "binding.remove"
)

type bindingRequest struct {
	AgentID   string          `json:"agentId"`
	LiveGuard auth.GuardProof `json:"liveGuard"`
}

func (rt *Router) auditBinding(r *http.Request, action, peerID, agentID, decision string) {
	if rt.auditLog == nil {
		return
	}
	meta, _ := json.Marshal(map[string]string{"agentId": agentID, "peerId": peerID})
	target := peerID
	_ = rt.auditLog.Append(r.Context(), domain.AuditEvent{
		ID: domain.NewID(domain.PrefixAudit), ActorID: sessionOwner(r), Action: action,
		TargetID: &target, Decision: decision, Metadata: meta, HappenedAt: time.Now().UTC(),
	})
}

// agentAllowed enforces the canvas wiring for a request that declares which
// agent is speaking. It writes the 403 itself and returns false on denial.
// Requests that declare no agent are not checked here (older plugins). The
// wiring is opt-in per owner: until the owner has drawn at least one binding,
// every agent is allowed (unless BindingsStrict is on: then no binding means
// denied), so deploying the plugin never cuts off a working setup.
func (rt *Router) agentAllowed(w http.ResponseWriter, r *http.Request, agentID, peerID string) bool {
	if rt.bindings == nil {
		return true
	}
	owner := sessionOwner(r)
	all, err := rt.bindings.ListBindings(r.Context(), owner)
	if err == nil && len(all) == 0 && !rt.strictBindings() {
		return true
	}
	ok := false
	if err == nil {
		ok, _ = rt.bindings.HasBinding(r.Context(), owner, agentID, peerID)
	}
	if !ok {
		rt.auditBinding(r, "binding.denied", peerID, agentID, "deny")
		writeProblem(w, http.StatusForbidden)
	}
	return ok
}

func (rt *Router) handleListBindings(w http.ResponseWriter, r *http.Request) {
	list, err := rt.bindings.ListBindings(r.Context(), sessionOwner(r))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bindings": list, "strict": rt.strictBindings()})
}

func (rt *Router) bindingMutation(w http.ResponseWriter, r *http.Request, action string) (peerID, agentID string, ok bool) {
	var req bindingRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return "", "", false
	}
	peerID = r.PathValue("peer_id")
	if !validID(peerID) || !domain.ValidAgentID(req.AgentID) {
		writeProblem(w, http.StatusBadRequest)
		return "", "", false
	}
	if !rt.ownedPeerGuarded(w, r, peerID, action, req.LiveGuard) {
		return "", "", false
	}
	return peerID, req.AgentID, true
}

func (rt *Router) handleSetBinding(w http.ResponseWriter, r *http.Request) {
	peerID, agentID, ok := rt.bindingMutation(w, r, actionBindingSet)
	if !ok {
		return
	}
	peer, err := rt.peers.GetPeer(r.Context(), peerID)
	if err != nil {
		writeError(w, err)
		return
	}
	if peer.Status == domain.PeerRevoked || peer.Status == domain.PeerRejected {
		writeProblem(w, http.StatusConflict)
		return
	}
	b := domain.Binding{ID: domain.NewID(domain.PrefixBinding), OwnerID: sessionOwner(r), AgentID: agentID, PeerID: peerID, CreatedAt: time.Now().UTC()}
	if err := rt.bindings.PutBinding(r.Context(), b); err != nil {
		writeError(w, err)
		return
	}
	rt.auditBinding(r, actionBindingSet, peerID, agentID, "allow")
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (rt *Router) handleRemoveBinding(w http.ResponseWriter, r *http.Request) {
	peerID, agentID, ok := rt.bindingMutation(w, r, actionBindingRemove)
	if !ok {
		return
	}
	removed, err := rt.bindings.DeleteBinding(r.Context(), sessionOwner(r), agentID, peerID)
	if err != nil {
		writeError(w, err)
		return
	}
	if !removed {
		writeProblem(w, http.StatusNotFound)
		return
	}
	rt.auditBinding(r, actionBindingRemove, peerID, agentID, "allow")
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}
