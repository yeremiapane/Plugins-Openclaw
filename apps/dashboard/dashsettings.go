package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// minIdleMinutes keeps an admin from setting an idle limit so short that the
// dashboard becomes unusable (the UI keepalive pings once a minute).
const minIdleMinutes = 5

// dashSettings are the dashboard's own, admin-editable settings. They live in
// a small JSON file beside the users file, so they survive restarts.
type dashSettings struct {
	IdleMinutes  int      `json:"idleMinutes"`
	HiddenAgents []string `json:"hiddenAgents,omitempty"`
}

func settingsFilePath(usersFile string) string {
	if usersFile == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(usersFile), "dashboard-settings.json")
}

func (s *server) maxIdleMinutes() int { return int(s.cfg.SessionTTL / time.Minute) }

func (s *server) idleMinutes() int { return int(s.sess.idleTTL() / time.Minute) }

func (s *server) validIdle(m int) bool { return m >= minIdleMinutes && m <= s.maxIdleMinutes() }

// loadDashSettings applies the saved idle limit, if any and still valid.
func (s *server) loadDashSettings() {
	path := settingsFilePath(s.cfg.UsersFile)
	if path == "" {
		return
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			slog.Warn("dashboard settings unreadable, using defaults", "error", err)
		}
		return
	}
	var v dashSettings
	if err := json.Unmarshal(raw, &v); err != nil {
		slog.Warn("dashboard settings invalid, using defaults")
		return
	}
	s.hidden.replace(v.HiddenAgents)
	if !s.validIdle(v.IdleMinutes) {
		slog.Warn("dashboard idle setting invalid, using the default")
		return
	}
	s.sess.setIdle(time.Duration(v.IdleMinutes) * time.Minute)
}

// persistSettings writes every saved setting (idle limit and hidden agents) in one file.
func (s *server) persistSettings() error {
	path := settingsFilePath(s.cfg.UsersFile)
	if path == "" {
		return nil
	}
	return saveDashSettings(path, dashSettings{IdleMinutes: s.idleMinutes(), HiddenAgents: s.hidden.list()})
}

func saveDashSettings(path string, v dashSettings) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (s *server) mountDashSettings(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/settings/dashboard", s.requireSession(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, s.dashSettingsView())
	}))
	mux.HandleFunc("POST /api/settings/dashboard", s.userWrite(s.handleDashSettings))
}

func (s *server) dashSettingsView() map[string]any {
	return map[string]any{
		"idleMinutes": s.idleMinutes(), "minIdleMinutes": minIdleMinutes, "maxIdleMinutes": s.maxIdleMinutes(),
		"persisted": settingsFilePath(s.cfg.UsersFile) != "",
	}
}

func (s *server) handleDashSettings(w http.ResponseWriter, r *http.Request) {
	var b struct {
		IdleMinutes int    `json:"idleMinutes"`
		Current     string `json:"current"`
	}
	if !readBody(w, r, &b) {
		return
	}
	if !s.validIdle(b.IdleMinutes) {
		problem(w, http.StatusBadRequest, fmt.Sprintf("idle timeout must be %d-%d minutes", minIdleMinutes, s.maxIdleMinutes()))
		return
	}
	keepWrite(r)
	gen, ok := s.confirm(w, r, b.Current)
	if !ok {
		return
	}
	actor := currentUser(r).Name
	if err := s.users.whileCurrent(actor, gen, func() error {
		if path := settingsFilePath(s.cfg.UsersFile); path != "" {
			if err := saveDashSettings(path, dashSettings{IdleMinutes: b.IdleMinutes, HiddenAgents: s.hidden.list()}); err != nil {
				return err
			}
		}
		s.sess.setIdle(time.Duration(b.IdleMinutes) * time.Minute)
		return nil
	}); err != nil {
		if errors.Is(err, errStepUpStale) {
			s.userErr(w, err)
			return
		}
		slog.Error("dashboard settings save", "error", err)
		problem(w, http.StatusInternalServerError, "could not save settings")
		return
	}
	s.audit(r, "settings.idle", fmt.Sprint(b.IdleMinutes))
	writeJSON(w, http.StatusOK, s.dashSettingsView())
}
