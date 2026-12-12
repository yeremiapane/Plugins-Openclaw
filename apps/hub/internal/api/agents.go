package api

import (
	"net/http"

	"github.com/openclaw/superlink/hub/internal/domain"
)

type reportAgentsRequest struct {
	// Runtime attributes the whole list. Owner reports default to openclaw
	// (older plugins send none); peer reports may leave it empty.
	Runtime string             `json:"runtime"`
	Agents  []domain.AgentInfo `json:"agents"`
}

// handleOwnerReportAgents replaces the calling owner's reported agent list.
func (rt *Router) handleOwnerReportAgents(w http.ResponseWriter, r *http.Request) {
	var req reportAgentsRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	runtime := req.Runtime
	if runtime == "" {
		runtime = "openclaw"
	}
	if !domain.ValidRuntime(runtime) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	list, ok := domain.NormalizeAgents(req.Agents, true)
	if !ok {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	for i := range list {
		list[i].Runtime = runtime
	}
	if err := rt.agents.ReplaceOwnerAgents(r.Context(), sessionOwner(r), runtime, list); err != nil {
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
	if req.Runtime != "" && !domain.ValidRuntime(req.Runtime) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	list, ok := domain.NormalizeAgents(req.Agents, false)
	if !ok {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	for i := range list {
		// A peer host may carry several runtimes at once (e.g. Hermes plus Claude Code),
		// so each agent may name its own; the request-level runtime is the default.
		if list[i].Runtime == "" {
			list[i].Runtime = req.Runtime
		}
		if list[i].Runtime != "" && !domain.ValidRuntime(list[i].Runtime) {
			writeProblem(w, http.StatusBadRequest)
			return
		}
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
