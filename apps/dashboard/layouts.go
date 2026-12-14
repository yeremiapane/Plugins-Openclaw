package main

import (
	"encoding/json"
	"log/slog"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sync"
)

const (
	maxLayoutNodes  = 600
	maxLayoutAgents = 200
	maxLayoutCoord  = 1e6
	maxLayoutBody   = 128 << 10
)

type layoutPoint struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

// mapLayout is one account's saved view of the map: where each node sits and
// the display switches. It is stored on the server so every browser the same
// account signs in from shows the same map.
type mapLayout struct {
	Positions   map[string]layoutPoint `json:"positions"`
	ShowConvs   bool                   `json:"showConvs"`
	Top         int                    `json:"top"`
	LocalAgents []string               `json:"localAgents"`
	ShowHidden  bool                   `json:"showHidden"`
}

func (l *mapLayout) valid() bool {
	if len(l.Positions) > maxLayoutNodes || len(l.LocalAgents) > maxLayoutAgents || l.Top < 0 || l.Top > 20 {
		return false
	}
	for id, p := range l.Positions {
		if id == "" || len(id) > 200 || !cleanText(id, 200, false) {
			return false
		}
		if math.IsNaN(p.X) || math.IsNaN(p.Y) || math.Abs(p.X) > maxLayoutCoord || math.Abs(p.Y) > maxLayoutCoord {
			return false
		}
	}
	for _, a := range l.LocalAgents {
		if !agentRe.MatchString(a) {
			return false
		}
	}
	return true
}

type layoutStore struct {
	mu    sync.Mutex
	path  string
	byUse map[string]mapLayout
}

func layoutFilePath(usersFile string) string {
	if usersFile == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(usersFile), "dashboard-layouts.json")
}

func (ls *layoutStore) load(path string) {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	ls.path = path
	ls.byUse = map[string]mapLayout{}
	if path == "" {
		return
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if !os.IsNotExist(err) {
			slog.Warn("dashboard layouts unreadable, starting empty", "error", err)
		}
		return
	}
	var m map[string]mapLayout
	if json.Unmarshal(raw, &m) != nil {
		slog.Warn("dashboard layouts file is not valid JSON, starting empty")
		return
	}
	for k, v := range m {
		if v.valid() {
			ls.byUse[k] = v
		}
	}
}

func (ls *layoutStore) get(user string) (mapLayout, bool) {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	v, ok := ls.byUse[user]
	return v, ok
}

func (ls *layoutStore) put(user string, v mapLayout) error {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	if ls.byUse == nil {
		ls.byUse = map[string]mapLayout{}
	}
	old, had := ls.byUse[user]
	ls.byUse[user] = v
	if ls.path == "" {
		return nil
	}
	raw, err := json.Marshal(ls.byUse)
	if err == nil {
		tmp := ls.path + ".tmp"
		if err = os.WriteFile(tmp, raw, 0o600); err == nil {
			err = os.Rename(tmp, ls.path)
		}
	}
	if err != nil {
		if had {
			ls.byUse[user] = old
		} else {
			delete(ls.byUse, user)
		}
	}
	return err
}

func (s *server) mountLayouts(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/me/layout", s.requireSession(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		v, ok := s.layouts.get(currentUser(r).Name)
		if !ok {
			writeJSON(w, http.StatusOK, map[string]any{"saved": false})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"saved": true, "layout": v})
	}))
	// Not counted against the write limit: a drag saves often and it only
	// touches the caller's own view.
	mux.HandleFunc("POST /api/me/layout", s.requireSession(func(w http.ResponseWriter, r *http.Request) {
		if !sameOrigin(r) {
			problem(w, http.StatusForbidden, "cross-origin request refused")
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		var v mapLayout
		r.Body = http.MaxBytesReader(w, r.Body, maxLayoutBody)
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&v); err != nil || dec.More() {
			problem(w, http.StatusBadRequest, "invalid request body")
			return
		}
		if v.Positions == nil {
			v.Positions = map[string]layoutPoint{}
		}
		if v.LocalAgents == nil {
			v.LocalAgents = []string{}
		}
		if !v.valid() {
			problem(w, http.StatusBadRequest, "invalid layout")
			return
		}
		if err := s.layouts.put(currentUser(r).Name, v); err != nil {
			slog.Error("dashboard layout save", "error", err)
			problem(w, http.StatusInternalServerError, "could not save layout")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"saved": true})
	}))
}
