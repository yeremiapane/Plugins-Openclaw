package main

import (
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"embed"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

//go:embed web
var webFS embed.FS

const (
	maxHubBody   = 4 << 20
	maxLoginBody = 1 << 10
)

var idRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// allowedQuery is the only set of query keys forwarded to the Hub. The Hub
// validates values strictly; unknown keys are refused here with 400.
var allowedQuery = map[string]bool{
	"limit": true, "cursor": true, "status": true, "state": true, "peer_id": true,
	"quarantined": true, "since": true, "until": true, "action": true, "actor_id": true,
}

// hubRoutes maps the BFF's read-only API onto the Hub's admin routes. This
// table is the whole upstream surface: the BFF cannot reach any other Hub
// path, and only issues GET.
var hubRoutes = map[string]string{
	"peers":         "/v1/peers",
	"pairings":      "/v1/pairings",
	"invites":       "/v1/invites",
	"bindings":      "/v1/bindings",
	"agents":        "/v1/agents",
	"conversations": "/v1/conversations",
	"deliveries":    "/v1/deliveries",
	"audit-events":  "/v1/audit-events",
	"config":        "/v1/admin/config",
}

type server struct {
	cfg      config
	sess     *sessions
	hub      *http.Client
	hubBase  *url.URL
	hosts    map[string]bool
	cookie   string        // session cookie name (__Host- prefixed under TLS)
	verify   chan struct{} // bounds concurrent password verifications
	staticFS http.Handler
	signer   *signer // nil = read-only dashboard
	users    *userStore
	writes   *writeLimiter
	hidden   hiddenAgents
	layouts  layoutStore
}

func newHubClient(c config) (*http.Client, error) {
	tr := &http.Transport{
		Proxy:               nil, // never route Hub traffic through an env proxy
		TLSHandshakeTimeout: 10 * time.Second,
		MaxIdleConns:        4,
		IdleConnTimeout:     60 * time.Second,
	}
	if c.HubURL.Scheme == "https" {
		tc := &tls.Config{MinVersion: tls.VersionTLS13}
		if c.HubCAFile != "" {
			pem, err := os.ReadFile(c.HubCAFile)
			if err != nil {
				return nil, err
			}
			pool := x509.NewCertPool()
			if !pool.AppendCertsFromPEM(pem) {
				return nil, errors.New("DASH_HUB_CA_FILE holds no certificates")
			}
			tc.RootCAs = pool
		}
		if c.HubCertFile != "" {
			cert, err := tls.LoadX509KeyPair(c.HubCertFile, c.HubKeyFile)
			if err != nil {
				return nil, err
			}
			tc.Certificates = []tls.Certificate{cert}
		}
		tr.TLSClientConfig = tc
	}
	return &http.Client{
		Transport:     tr,
		Timeout:       15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}, nil
}

func newServer(c config) (*server, error) {
	hc, err := newHubClient(c)
	if err != nil {
		return nil, err
	}
	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		return nil, err
	}
	s := &server{
		cfg: c, hub: hc, hubBase: c.HubURL, hosts: map[string]bool{},
		cookie: "sl_dash", verify: make(chan struct{}, 2),
		sess:     newSessions(c.SessionTTL, c.IdleTTL, c.MaxFailures, c.Lockout),
		staticFS: http.FileServerFS(sub),
	}
	s.writes = &writeLimiter{max: 60, now: time.Now}
	admin := c.AdminUser
	if admin == "" {
		admin = "admin"
	}
	if c.UsersFile != "" {
		if s.users, err = openUsers(c.UsersFile, admin, c.PasswordHash); err != nil {
			return nil, err
		}
	} else {
		s.users = newStaticUsers(admin, c.PasswordHash)
	}
	if c.SignKeyFile != "" {
		if s.signer, err = loadSigner(c.SignKeyFile); err != nil {
			return nil, err
		}
	}
	if c.secureCookie() {
		s.cookie = "__Host-sl_dash"
	}
	s.loadDashSettings()
	s.layouts.load(layoutFilePath(c.UsersFile))
	if c.UsersFile != "" { // sessions survive a restart (e.g. an update) instead of logging everyone out
		s.sess.restore(filepath.Join(filepath.Dir(c.UsersFile), "dashboard-sessions.json"))
	}
	for _, h := range c.AllowedHosts {
		s.hosts[strings.ToLower(h)] = true
	}
	return s, nil
}

func (s *server) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/login", s.handleLogin)
	mux.HandleFunc("POST /api/logout", s.requireSession(s.handleLogout))
	mux.HandleFunc("GET /api/session", s.requireSession(s.handleSession))
	mux.HandleFunc("GET /api/hub/peers/{id}", s.requireSession(s.handlePeer))
	mux.HandleFunc("GET /api/hub/pairings/{id}", s.requireSession(s.handlePairing))
	mux.HandleFunc("GET /api/hub/conversations/{id}", s.requireSession(s.handleConversation(false)))
	mux.HandleFunc("GET /api/hub/conversations/{id}/content", s.requireSession(s.requireRole(roleAdmin, s.handleConversation(true))))
	mux.HandleFunc("GET /api/hub/{name}", s.requireSession(s.handleList))
	s.mountUsers(mux)
	s.mountDashSettings(mux)
	s.mountHiddenAgents(mux)
	s.mountLayouts(mux)
	s.mountWrites(mux)
	mux.Handle("GET /", s.staticFS)
	return s.guard(mux)
}

// guard enforces the Host allowlist (DNS-rebinding defence) and sets the
// security headers on every response.
func (s *server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		h.Set("Content-Security-Policy",
			"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; "+
				"base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
		if s.cfg.secureCookie() {
			h.Set("Strict-Transport-Security", "max-age=63072000")
		}
		if !s.hosts[strings.ToLower(r.Host)] {
			http.NotFound(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func problem(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

func (s *server) sessionOf(r *http.Request) (cookie, csrf string, ok bool) {
	cookie, csrf, _, ok = s.sessionUser(r)
	return
}

func (s *server) sessionUser(r *http.Request) (cookie, csrf, user string, ok bool) {
	c, err := r.Cookie(s.cookie)
	if err != nil {
		return "", "", "", false
	}
	csrf, user, ok = s.sess.get(c.Value)
	return c.Value, csrf, user, ok
}

type ctxKey struct{}

// currentUser is the authenticated, still-enabled user behind this request.
func currentUser(r *http.Request) userView {
	u, _ := r.Context().Value(ctxKey{}).(userView)
	return u
}

// requireRole refuses callers below min. The role is read from the user store
// on every request, so a demotion or disable takes effect immediately.
func (s *server) requireRole(min string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if roleRank(currentUser(r).Role) < roleRank(min) {
			problem(w, http.StatusForbidden, "your role ("+currentUser(r).Role+") may not do this")
			return
		}
		next(w, r)
	}
}

func (s *server) requireSession(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cookie, csrf, name, ok := s.sessionUser(r)
		if !ok {
			problem(w, http.StatusUnauthorized, "login required")
			return
		}
		uv, found := s.users.get(name)
		if !found || uv.Disabled {
			s.sess.destroy(cookie)
			problem(w, http.StatusUnauthorized, "login required")
			return
		}
		r = r.WithContext(context.WithValue(r.Context(), ctxKey{}, uv))
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-CSRF-Token")), []byte(csrf)) != 1 {
				problem(w, http.StatusForbidden, "bad csrf token")
				return
			}
		}
		next(w, r)
	}
}

// sameOrigin rejects cross-site POSTs (SameSite=Strict is the first line).
func sameOrigin(r *http.Request) bool {
	o := r.Header.Get("Origin")
	if o == "" {
		return false
	}
	u, err := url.Parse(o)
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return err == nil && u.Scheme == scheme && strings.EqualFold(u.Host, r.Host)
}

func clientIP(r *http.Request) string {
	h, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return h // never trust X-Forwarded-For: the BFF is not behind a proxy
}

func (s *server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if !sameOrigin(r) {
		problem(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	src := clientIP(r)
	if !s.sess.tryAcquire(src) {
		w.Header().Set("Retry-After", "900")
		problem(w, http.StatusTooManyRequests, "too many failed attempts")
		return
	}
	select { // cap concurrent PBKDF2 work: a burst must not become a CPU DoS
	case s.verify <- struct{}{}:
		defer func() { <-s.verify }()
	default:
		s.sess.release(src)
		problem(w, http.StatusTooManyRequests, "busy, retry shortly")
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxLoginBody)
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Password == "" {
		problem(w, http.StatusBadRequest, "password required")
		return
	}
	name := strings.ToLower(strings.TrimSpace(body.Username))
	if name == "" {
		name = s.cfg.AdminUser // single-password logins keep working
		if name == "" {
			name = "admin"
		}
	}
	// Per-account lockout, so one valid login cannot reset guesses against another account.
	// Keyed by account AND source: a stranger's failures lock only their own address out of the account,
	// never the real owner of the account.
	ukey := "user:" + name + "@" + src
	if !userNameRe.MatchString(name) {
		ukey = "user:invalid@" + src
	}
	if !s.sess.tryAcquire(ukey) {
		w.Header().Set("Retry-After", "900")
		problem(w, http.StatusTooManyRequests, "too many failed attempts")
		return
	}
	// credentials() hands back a dummy hash for unknown/disabled users, so the
	// PBKDF2 work (and timing) is the same either way.
	hash, _, enabled := s.users.credentials(name)
	if !verifyPassword(hash, body.Password) || !enabled {
		slog.Warn("dashboard login failed", "src", src)
		problem(w, http.StatusUnauthorized, "invalid credentials")
		return
	}
	s.sess.release(src) // a success must not erase the source's earlier failures
	s.sess.clearFailures(ukey)
	if old, err := r.Cookie(s.cookie); err == nil {
		s.sess.destroy(old.Value) // never reuse a presented session
	}
	cookie, csrf := s.sess.create(name)
	slog.Info("dashboard login", "user", name)
	http.SetCookie(w, &http.Cookie{
		Name: s.cookie, Value: cookie, Path: "/", HttpOnly: true, Secure: s.cfg.secureCookie(),
		SameSite: http.SameSiteStrictMode, MaxAge: int(s.cfg.SessionTTL.Seconds()),
	})
	uv, _ := s.users.get(name)
	writeJSON(w, http.StatusOK, s.sessionInfo(csrf, uv))
}

func (s *server) sessionInfo(csrf string, u userView) map[string]any {
	return map[string]any{"csrf": csrf, "writes": s.signer != nil, "user": u.Name, "role": u.Role, "userMgmt": s.users.managed()}
}

func (s *server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if c, _, ok := s.sessionOf(r); ok {
		s.sess.destroy(c)
	}
	http.SetCookie(w, &http.Cookie{Name: s.cookie, Value: "", Path: "/", MaxAge: -1,
		HttpOnly: true, Secure: s.cfg.secureCookie(), SameSite: http.SameSiteStrictMode})
	writeJSON(w, http.StatusOK, map[string]string{"status": "logged out"})
}

func (s *server) handleSession(w http.ResponseWriter, r *http.Request) {
	_, csrf, _ := s.sessionOf(r)
	writeJSON(w, http.StatusOK, s.sessionInfo(csrf, currentUser(r)))
}

func (s *server) handleList(w http.ResponseWriter, r *http.Request) {
	path, ok := hubRoutes[r.PathValue("name")]
	if !ok {
		http.NotFound(w, r)
		return
	}
	s.forward(w, r, path)
}

func (s *server) handlePairing(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !idRe.MatchString(id) {
		problem(w, http.StatusBadRequest, "invalid id")
		return
	}
	s.forward(w, r, "/v1/pairings/"+url.PathEscape(id))
}

func (s *server) handlePeer(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !idRe.MatchString(id) {
		problem(w, http.StatusBadRequest, "invalid id")
		return
	}
	s.forward(w, r, "/v1/peers/"+url.PathEscape(id))
}

// handleConversation relays one conversation's detail. The metadata view is
// open to every role; the content view (message text) is admin-only and logged.
func (s *server) handleConversation(content bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if !idRe.MatchString(id) {
			problem(w, http.StatusBadRequest, "invalid id")
			return
		}
		extra := url.Values{}
		if content {
			extra.Set("content", "1")
			slog.Info("dashboard conversation content read", "user", currentUser(r).Name, "conversation", id)
		}
		s.forwardWith(w, r, "/v1/conversations/"+url.PathEscape(id), extra)
	}
}

// forward performs one read-only Hub call. The browser never sees the Hub
// URL, token or certificates; only the Hub's JSON body is relayed.
func (s *server) forward(w http.ResponseWriter, r *http.Request, hubPath string) {
	s.forwardWith(w, r, hubPath, nil)
}

// forwardWith is forward plus fixed query values the browser cannot choose.
func (s *server) forwardWith(w http.ResponseWriter, r *http.Request, hubPath string, extra url.Values) {
	q := url.Values{}
	for k, vs := range r.URL.Query() {
		if !allowedQuery[k] || len(vs) != 1 || len(vs[0]) > 512 {
			problem(w, http.StatusBadRequest, "unsupported query parameter")
			return
		}
		q.Set(k, vs[0])
	}
	for k, v := range extra {
		q[k] = v
	}
	u := *s.hubBase
	u.Path = hubPath
	u.RawQuery = q.Encode()
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, u.String(), nil)
	if err != nil {
		problem(w, http.StatusInternalServerError, "request error")
		return
	}
	req.Header.Set("Authorization", "Bearer "+s.cfg.HubToken)
	req.Header.Set("Accept", "application/json")

	resp, err := s.hub.Do(req)
	if err != nil {
		problem(w, http.StatusBadGateway, "hub unreachable")
		return
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxHubBody+1))
	if err != nil || len(data) > maxHubBody {
		problem(w, http.StatusBadGateway, "hub response unusable")
		return
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusBadRequest, http.StatusNotFound:
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(data)
	case http.StatusUnauthorized, http.StatusForbidden:
		// A Hub credential problem is an operator issue, not a dashboard logout.
		problem(w, http.StatusBadGateway, "hub rejected the dashboard credentials")
	default:
		problem(w, http.StatusBadGateway, "hub error")
	}
}
