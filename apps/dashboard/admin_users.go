package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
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
func (s *server) stepUp(w http.ResponseWriter, name, password string) (uint64, bool) {
	key := "stepup:" + name
	if !s.sess.tryAcquire(key) {
		w.Header().Set("Retry-After", "900")
		problem(w, http.StatusTooManyRequests, "too many failed attempts")
		return 0, false
	}
	select {
	case s.verify <- struct{}{}:
		defer func() { <-s.verify }()
	default:
		s.sess.release(key)
		problem(w, http.StatusTooManyRequests, "busy, retry shortly")
		return 0, false
	}
	hash, gen, ok := s.users.credentialProof(name)
	if !ok || !verifyPassword(hash, password) {
		problem(w, http.StatusForbidden, "password incorrect")
		return 0, false
	}
	s.sess.clearFailures(key)
	return gen, true
}

// confirm re-verifies the acting admin's password for privilege-changing user
// actions, so a hijacked session alone cannot mint or take over accounts.
func (s *server) confirm(w http.ResponseWriter, r *http.Request, current string) (uint64, bool) {
	if current == "" || len(current) > maxPasswordLen {
		problem(w, http.StatusBadRequest, "your current password is required")
		return 0, false
	}
	return s.stepUp(w, currentUser(r).Name, current)
}

func (s *server) userErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errNoUserStore), errors.Is(err, errStepUpStale):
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
type writeHoldKey struct{}

func keepWrite(r *http.Request) {
	hold, _ := r.Context().Value(writeHoldKey{}).(*writeHold)
	if hold != nil {
		hold.keep()
	}
}

func (s *server) userWrite(h http.HandlerFunc) http.HandlerFunc {
	return s.requireSession(func(w http.ResponseWriter, r *http.Request) {
		hold := s.openWrite(w, r)
		if hold == nil {
			return
		}
		defer hold.refund()
		w.Header().Set("Cache-Control", "no-store")
		h(w, r.WithContext(context.WithValue(r.Context(), writeHoldKey{}, hold)))
	})
}

func (s *server) mountUsers(mux *http.ServeMux) {
	// The dashboard has one account, the admin. It can change its own password.
	mux.HandleFunc("POST /api/me/password", s.userWrite(s.handleOwnPassword))
}

func (s *server) audit(r *http.Request, action, target string) {
	slog.Info("dashboard user admin", "user", currentUser(r).Name, "action", action, "target", target)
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
	keepWrite(r)
	gen, ok := s.stepUp(w, me.Name, b.Current)
	if !ok {
		return
	}
	hash, ok := s.hashBounded(w, b.Password)
	if !ok {
		return
	}
	if err := s.users.updateAs(me.Name, gen, me.Name, func(u *user) { u.Hash = hash }); err != nil {
		s.userErr(w, err)
		return
	}
	s.sess.destroyUser(me.Name, sessionCookie(s, r, me.Name))
	s.audit(r, "user.password-change", me.Name)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}
