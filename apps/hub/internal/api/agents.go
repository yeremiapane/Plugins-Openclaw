package api

import (
	"net/http"
	"sort"

	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
)

const actionAgentsReport = "agents.report"

// AgentReportResource binds a report to the runtime and the normalized agent
// ids. Names and skills are display data; the ids decide which rows are replaced.
func AgentReportResource(runtime string, ids []string) string {
	sorted := append([]string(nil), ids...)
	sort.Strings(sorted)
	parts := make([]string, 0, 1+len(sorted))
	parts = append(parts, runtime)
	parts = append(parts, sorted...)
	return ContentResource(parts...)
}

type reportAgentsRequest struct {
	// Runtime attributes the whole list. Owner reports default to openclaw
	// (older plugins send none); peer reports may leave it empty.
	Runtime   string             `json:"runtime"`
	Agents    []domain.AgentInfo `json:"agents"`
	LiveGuard auth.GuardProof    `json:"liveGuard"`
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
	ids := make([]string, len(list))
	for i := range list {
		ids[i] = list[i].ID
	}
	// Normalize first so a malformed list stays a 400. The owner bearer alone
	// must not be able to replace the directory.
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), sessionOwner(r), token, enrollment.GuardBinding{Action: actionAgentsReport, PairingID: AgentReportResource(runtime, ids)}) {
		writeProblem(w, http.StatusForbidden)
		return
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
	peerID, err := rt.authenticatePeer(w, r)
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
