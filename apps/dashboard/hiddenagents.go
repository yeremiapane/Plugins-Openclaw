package main

import (
	"fmt"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"sync"
)

// maxHiddenAgents bounds the saved list so the settings file stays small.
const maxHiddenAgents = 500

// hiddenAgents is the set of agents an admin chose to hide from the map. A
// hidden agent cannot be configured from the dashboard until it is shown again.
// Keys are "peerId|agentId"; peerId is empty for an agent on the owner side.
// Hiding is a dashboard setting only: it does not stop the Hub routing messages.
type hiddenAgents struct {
	mu  sync.RWMutex
	set map[string]struct{}
}

func agentKey(peerID, agentID string) string { return peerID + "|" + agentID }

func (h *hiddenAgents) has(peerID, agentID string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	_, ok := h.set[agentKey(peerID, agentID)]
	return ok
}

// list returns the keys in a stable order.
func (h *hiddenAgents) list() []string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]string, 0, len(h.set))
	for k := range h.set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func (h *hiddenAgents) replace(keys []string) {
	set := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		if validAgentKey(k) && len(set) < maxHiddenAgents {
			set[k] = struct{}{}
		}
	}
	h.mu.Lock()
	h.set = set
	h.mu.Unlock()
}

func splitAgentKey(k string) (peerID, agentID string, ok bool) {
	i := strings.Index(k, "|")
	if i < 0 {
		return "", "", false
	}
	return k[:i], k[i+1:], true
}

func validAgentKey(k string) bool {
	p, a, ok := splitAgentKey(k)
	return ok && (p == "" || idRe.MatchString(p)) && a != "" && len(a) <= 80 && cleanText(a, 80, false)
}

// agentHidden reports whether the agent is hidden; owner-side agents use peerID "".
func (s *server) agentHidden(peerID, agentID string) bool { return s.hidden.has(peerID, agentID) }

// refuseHidden answers 403 and returns true when the agent is hidden.
func (s *server) refuseHidden(w http.ResponseWriter, peerID, agentID string) bool {
	if !s.agentHidden(peerID, agentID) {
		return false
	}
	problem(w, http.StatusForbidden, "this agent is hidden from the dashboard: show it again to configure it")
	return true
}

type hiddenEntry struct {
	PeerID  string `json:"peerId"`
	AgentID string `json:"agentId"`
}

func (s *server) hiddenView() map[string]any {
	items := []hiddenEntry{}
	for _, k := range s.hidden.list() {
		if p, a, ok := splitAgentKey(k); ok {
			items = append(items, hiddenEntry{PeerID: p, AgentID: a})
		}
	}
	return map[string]any{"hidden": items, "persisted": settingsFilePath(s.cfg.UsersFile) != ""}
}

func (s *server) mountHiddenAgents(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/settings/agents", s.requireSession(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, s.hiddenView())
	}))
	mux.HandleFunc("POST /api/settings/agents", s.userWrite(s.handleHideAgent))
}

func (s *server) handleHideAgent(w http.ResponseWriter, r *http.Request) {
	var b struct {
		PeerID  string `json:"peerId"`
		AgentID string `json:"agentId"`
		Hidden  bool   `json:"hidden"`
	}
	if !readBody(w, r, &b) {
		return
	}
	key := agentKey(b.PeerID, b.AgentID)
	if !validAgentKey(key) {
		problem(w, http.StatusBadRequest, "invalid agent")
		return
	}
	before := s.hidden.list()
	next := make([]string, 0, len(before)+1)
	for _, k := range before {
		if k != key {
			next = append(next, k)
		}
	}
	if b.Hidden {
		if len(next) >= maxHiddenAgents {
			problem(w, http.StatusBadRequest, fmt.Sprintf("at most %d agents can be hidden", maxHiddenAgents))
			return
		}
		next = append(next, key)
	}
	keepWrite(r)
	s.hidden.replace(next)
	if err := s.persistSettings(); err != nil {
		s.hidden.replace(before)
		slog.Error("dashboard settings save", "error", err)
		problem(w, http.StatusInternalServerError, "could not save settings")
		return
	}
	action := "agent.show"
	if b.Hidden {
		action = "agent.hide"
	}
	s.audit(r, action, key)
	writeJSON(w, http.StatusOK, s.hiddenView())
}
