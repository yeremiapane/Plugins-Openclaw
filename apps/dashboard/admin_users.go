package main

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

func parseUnix(rfc3339 string) (int64, error) {
	t, err := time.Parse(time.RFC3339Nano, rfc3339)
	if err != nil {
		return 0, err
	}
	return t.UTC().Unix(), nil
}

// readBody decodes one small strict JSON object.
func readBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxWriteBody)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil || dec.More() {
		problem(w, http.StatusBadRequest, "invalid request body")
		return false
	}
	return true
}

// hashBounded runs PBKDF2 under the same concurrency cap as logins.
func (s *server) hashBounded(w http.ResponseWriter, pw string) (string, bool) {
	if !validPassword(pw) {
		problem(w, http.StatusBadRequest, "password must be 12-256 characters")
		return "", false
	}
	select {
	case s.verify <- struct{}{}:
		defer func() { <-s.verify }()
	default:
		problem(w, http.StatusTooManyRequests, "busy, retry shortly")
		return "", false
	}
	h, err := hashPassword(pw)
	if err != nil {
		problem(w, http.StatusInternalServerError, "hashing failed")
		return "", false
	}
	return h, true
}

// stepUp re-verifies the acting user's password for a sensitive action. Failed
// attempts count against a per-user lockout, separate from the login lockout.
func (s *server) stepUp(w http.ResponseWriter, name, password string) bool {
	key := "stepup:" + name
	if !s.sess.tryAcquire(key) {
		w.Header().Set("Retry-After", "900")
		problem(w, http.StatusTooManyRequests, "too many failed attempts")
		return false
	}
	select {
	case s.verify <- struct{}{}:
		defer func() { <-s.verify }()
	default:
		s.sess.release(key)
		problem(w, http.StatusTooManyRequests, "busy, retry shortly")
		return false
	}
	hash, _, ok := s.users.credentials(name)
	if !ok || !verifyPassword(hash, password) {
		problem(w, http.StatusForbidden, "password incorrect")
		return false
	}
	s.sess.clearFailures(key)
	return true
}

// confirm re-verifies the acting admin's password for privilege-changing user
// actions, so a hijacked session alone cannot mint or take over accounts.
func (s *server) confirm(w http.ResponseWriter, r *http.Request, current string) bool {
	if current == "" || len(current) > maxPasswordLen {
		problem(w, http.StatusBadRequest, "your current password is required")
		return false
	}
	return s.stepUp(w, currentUser(r).Name, current)
}

func (s *server) userErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errUserExists), errors.Is(err, errLastAdmin), errors.Is(err, errNoUserStore):
		problem(w, http.StatusConflict, err.Error())
	case errors.Is(err, errUserNotFound):
		problem(w, http.StatusNotFound, err.Error())
	default:
		slog.Error("user store", "error", err)
		problem(w, http.StatusInternalServerError, "could not save users")
	}
}

// userWrite wraps a mutating user handler with the write rate limit and the
// same-origin check (session + CSRF come from requireSession).
func (s *server) userWrite(min string, h http.HandlerFunc) http.HandlerFunc {
	return s.requireSession(s.requireRole(min, func(w http.ResponseWriter, r *http.Request) {
		if !s.writes.allow() {
			w.Header().Set("Retry-After", "60")
			problem(w, http.StatusTooManyRequests, "too many write actions, slow down")
			return
		}
		if !sameOrigin(r) {
			problem(w, http.StatusForbidden, "cross-origin request refused")
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		h(w, r)
	}))
}

func (s *server) mountUsers(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/users", s.requireSession(s.requireRole(roleAdmin, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, map[string]any{"items": s.users.list(), "managed": s.users.managed()})
	})))
	mux.HandleFunc("POST /api/users", s.userWrite(roleAdmin, s.handleUserAdd))
	mux.HandleFunc("POST /api/users/{name}/password", s.userWrite(roleAdmin, s.handleUserReset))
	mux.HandleFunc("POST /api/users/{name}/role", s.userWrite(roleAdmin, s.handleUserRole))
	mux.HandleFunc("POST /api/users/{name}/disabled", s.userWrite(roleAdmin, s.handleUserDisabled))
	mux.HandleFunc("DELETE /api/users/{name}", s.userWrite(roleAdmin, s.handleUserDelete))
	mux.HandleFunc("POST /api/me/password", s.userWrite(roleViewer, s.handleOwnPassword))
}

func (s *server) targetUser(w http.ResponseWriter, r *http.Request) (string, bool) {
	name := r.PathValue("name")
	if !userNameRe.MatchString(name) {
		problem(w, http.StatusBadRequest, "invalid user name")
		return "", false
	}
	return name, true
}

func (s *server) audit(r *http.Request, action, target string) {
	slog.Info("dashboard user admin", "user", currentUser(r).Name, "action", action, "target", target)
}

func (s *server) handleUserAdd(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Role     string `json:"role"`
		Current  string `json:"current"`
	}
	if !readBody(w, r, &b) {
		return
	}
	name := strings.ToLower(strings.TrimSpace(b.Username))
	if !userNameRe.MatchString(name) {
		problem(w, http.StatusBadRequest, "username: 3-32 chars of a-z 0-9 . _ -, starting with a letter or digit")
		return
	}
	if !validRole(b.Role) {
		problem(w, http.StatusBadRequest, "role must be viewer, operator or admin")
		return
	}
	if !s.users.managed() {
		s.userErr(w, errNoUserStore)
		return
	}
	if !s.confirm(w, r, b.Current) {
		return
	}
	hash, ok := s.hashBounded(w, b.Password)
	if !ok {
		return
	}
	if err := s.users.add(name, hash, b.Role); err != nil {
		s.userErr(w, err)
		return
	}
	s.audit(r, "user.add:"+b.Role, name)
	v, _ := s.users.get(name)
	writeJSON(w, http.StatusCreated, v)
}

func (s *server) handleUserReset(w http.ResponseWriter, r *http.Request) {
	name, ok := s.targetUser(w, r)
	if !ok {
		return
	}
	if name == currentUser(r).Name {
		problem(w, http.StatusConflict, "use change password for your own account")
		return
	}
	var b struct {
		Password string `json:"password"`
		Current  string `json:"current"`
	}
	if !readBody(w, r, &b) {
		return
	}
	if !s.confirm(w, r, b.Current) {
		return
	}
	hash, ok := s.hashBounded(w, b.Password)
	if !ok {
		return
	}
	if err := s.users.update(name, func(u *user) { u.Hash = hash }); err != nil {
		s.userErr(w, err)
		return
	}
	s.sess.destroyUser(name, sessionCookie(s, r, name))
	s.audit(r, "user.password-reset", name)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// sessionCookie returns the caller's cookie only when they are changing their
// own account (so they stay logged in); otherwise "" ends all of the target's sessions.
func sessionCookie(s *server, r *http.Request, target string) string {
	if currentUser(r).Name != target {
		return ""
	}
	if c, err := r.Cookie(s.cookie); err == nil {
		return c.Value
	}
	return ""
}

func (s *server) handleUserRole(w http.ResponseWriter, r *http.Request) {
	name, ok := s.targetUser(w, r)
	if !ok {
		return
	}
	var b struct {
		Role    string `json:"role"`
		Current string `json:"current"`
	}
	if !readBody(w, r, &b) {
		return
	}
	if !validRole(b.Role) {
		problem(w, http.StatusBadRequest, "role must be viewer, operator or admin")
		return
	}
	if name == currentUser(r).Name {
		problem(w, http.StatusConflict, "you cannot change your own role")
		return
	}
	if !s.confirm(w, r, b.Current) {
		return
	}
	if err := s.users.update(name, func(u *user) { u.Role = b.Role }); err != nil {
		s.userErr(w, err)
		return
	}
	s.audit(r, "user.role:"+b.Role, name)
	v, _ := s.users.get(name)
	writeJSON(w, http.StatusOK, v)
}

func (s *server) handleUserDisabled(w http.ResponseWriter, r *http.Request) {
	name, ok := s.targetUser(w, r)
	if !ok {
		return
	}
	var b struct {
		Disabled bool   `json:"disabled"`
		Current  string `json:"current"`
	}
	if !readBody(w, r, &b) {
		return
	}
	if name == currentUser(r).Name {
		problem(w, http.StatusConflict, "you cannot disable yourself")
		return
	}
	if !s.confirm(w, r, b.Current) {
		return
	}
	if err := s.users.update(name, func(u *user) { u.Disabled = b.Disabled }); err != nil {
		s.userErr(w, err)
		return
	}
	if b.Disabled {
		s.sess.destroyUser(name, "")
	}
	s.audit(r, "user.disabled", name)
	v, _ := s.users.get(name)
	writeJSON(w, http.StatusOK, v)
}

func (s *server) handleUserDelete(w http.ResponseWriter, r *http.Request) {
	name, ok := s.targetUser(w, r)
	if !ok {
		return
	}
	if name == currentUser(r).Name {
		problem(w, http.StatusConflict, "you cannot delete yourself")
		return
	}
	var b struct {
		Current string `json:"current"`
	}
	if !readBody(w, r, &b) {
		return
	}
	if !s.confirm(w, r, b.Current) {
		return
	}
	if err := s.users.remove(name); err != nil {
		s.userErr(w, err)
		return
	}
	s.sess.destroyUser(name, "")
	s.audit(r, "user.delete", name)
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

func (s *server) handleOwnPassword(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Current  string `json:"current"`
		Password string `json:"password"`
	}
	if !readBody(w, r, &b) {
		return
	}
	me := currentUser(r)
	if !s.users.managed() {
		s.userErr(w, errNoUserStore)
		return
	}
	if b.Current == "" || len(b.Current) > maxPasswordLen {
		problem(w, http.StatusBadRequest, "current password required")
		return
	}
	if !s.stepUp(w, me.Name, b.Current) {
		return
	}
	hash, ok := s.hashBounded(w, b.Password)
	if !ok {
		return
	}
	if err := s.users.update(me.Name, func(u *user) { u.Hash = hash }); err != nil {
		s.userErr(w, err)
		return
	}
	s.sess.destroyUser(me.Name, sessionCookie(s, r, me.Name))
	s.audit(r, "user.password-change", me.Name)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}
