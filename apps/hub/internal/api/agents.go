package api

import (
	"net/http"

	"github.com/openclaw/superlink/hub/internal/domain"
)

type reportAgentsRequest struct {
	Agents []domain.AgentInfo `json:"agents"`
}

// handleOwnerReportAgents replaces the calling owner's reported agent list.
func (rt *Router) handleOwnerReportAgents(w http.ResponseWriter, r *http.Request) {
	var req reportAgentsRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	list, ok := domain.NormalizeAgents(req.Agents, true)
	if !ok {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	if err := rt.agents.ReplaceOwnerAgents(r.Context(), sessionOwner(r), list); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "count": len(list)})
}

// handlePeerReportAgents replaces the calling peer's reported agent list. The
// peer proves itself with its body-bound signature, exactly like a peer upload,
// so it can only ever describe itself.
func (rt *Router) handlePeerReportAgents(w http.ResponseWriter, r *http.Request) {
	peerID, err := rt.peerAuth.Authenticate(r)
	if err != nil {
		writeProblem(w, http.StatusUnauthorized)
		return
	}
	var req reportAgentsRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	list, ok := domain.NormalizeAgents(req.Agents, false)
	if !ok {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	if err := rt.agents.ReplacePeerAgents(r.Context(), peerID, list); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "count": len(list)})
}

func (rt *Router) handleListAgents(w http.ResponseWriter, r *http.Request) {
	owner := sessionOwner(r)
	mine, err := rt.agents.ListOwnerAgents(r.Context(), owner)
	if err != nil {
		writeError(w, err)
		return
	}
	peers, err := rt.agents.ListPeerAgents(r.Context(), owner)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"owner": mine, "peers": peers})
}
