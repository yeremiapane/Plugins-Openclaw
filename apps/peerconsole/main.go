// Command superlink-peerconsole is the local console for a SuperLink peer.
//
// It listens on loopback only and lets whoever controls THIS machine see the pairing, switch the
// dangerous capabilities (skill writes, agent administration) and read the local audit trail.
// The switches live in <config dir>/local-policy.json, which the peer reads at start: a remote
// admin has no way to change them.
package main

import (
	"context"
	"crypto/rand"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

//go:embed web
var webFS embed.FS

type server struct {
	dir  string
	code string // one-time access code, printed to the terminal that started the console

	mu       sync.Mutex
	sessions map[string]string // session id -> csrf
	fails    int
	lockedTo time.Time
}

func defaultDir() string {
	if d := strings.TrimSpace(os.Getenv("SUPERLINK_PEER_CONFIG_DIR")); d != "" {
		return d
	}
	if d := strings.TrimSpace(os.Getenv("OPENCLAW_SUPERLINK_CONFIG_DIR")); d != "" {
		return d
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".openclaw", "superlink")
}

func randToken(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func isLoopback(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func main() {
	bind := os.Getenv("PEERCONSOLE_BIND_ADDR")
	if bind == "" {
		bind = "127.0.0.1:8099"
	}
	host, _, err := net.SplitHostPort(bind)
	if err != nil || !isLoopback(host) {
		fmt.Fprintln(os.Stderr, "PEERCONSOLE_BIND_ADDR must be a loopback host:port; this console is local-only")
		os.Exit(2)
	}
	dir := defaultDir()
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		fmt.Fprintln(os.Stderr, "peer config dir not found:", dir, "(join first, or set SUPERLINK_PEER_CONFIG_DIR)")
		os.Exit(2)
	}
	s := &server{dir: dir, code: randToken(9), sessions: map[string]string{}}
	_, port, _ := net.SplitHostPort(bind)
	srv := &http.Server{
		Addr: bind, Handler: s.handler(allowedHosts(port)),
		ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	fmt.Fprintf(os.Stderr, "Peer console: http://localhost:%s\nAccess code (shown once, valid while this process runs): %s\n", port, s.code)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	go func() {
		<-ctx.Done()
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(c)
	}()
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		slog.Error("console stopped", "error", err)
		os.Exit(1)
	}
}

func allowedHosts(port string) map[string]bool {
	m := map[string]bool{}
	for _, h := range []string{"localhost", "127.0.0.1", "[::1]"} {
		m[h+":"+port] = true
	}
	return m
}

func (s *server) handler(hosts map[string]bool) http.Handler {
	mux := http.NewServeMux()
	sub, _ := fs.Sub(webFS, "web")
	mux.Handle("GET /", http.FileServerFS(sub))
	mux.HandleFunc("POST /api/login", s.login)
	mux.HandleFunc("GET /api/status", s.auth(false, s.status))
	mux.HandleFunc("POST /api/policy", s.auth(true, s.setPolicy))
	mux.HandleFunc("GET /api/audit", s.auth(false, s.audit))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Host allow-list defeats DNS rebinding; a foreign Origin on a write is refused.
		if !hosts[r.Host] {
			http.NotFound(w, r)
			return
		}
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cache-Control", "no-store")
		if r.Method == http.MethodPost {
			if o := r.Header.Get("Origin"); o != "" && !hosts[strings.TrimPrefix(strings.TrimPrefix(o, "http://"), "https://")] {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, 4<<10)
		}
		mux.ServeHTTP(w, r)
	})
}

func (s *server) login(w http.ResponseWriter, r *http.Request) {
	var in struct{ Code string }
	if json.NewDecoder(r.Body).Decode(&in) != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	if constEq(in.Code, s.code) {
		s.fails = 0
		s.lockedTo = time.Time{}
	} else {
		if time.Now().Before(s.lockedTo) {
			s.mu.Unlock()
			http.Error(w, "locked", http.StatusTooManyRequests)
			return
		}
		s.fails++
		if s.fails >= 5 {
			s.fails, s.lockedTo = 0, time.Now().Add(5*time.Minute)
		}
		s.mu.Unlock()
		http.Error(w, "wrong code", http.StatusUnauthorized)
		return
	}
	id, csrf := randToken(32), randToken(24)
	s.sessions[id] = csrf
	s.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: "pc_session", Value: id, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
	writeJSON(w, map[string]string{"csrf": csrf})
}

func constEq(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	var v byte
	for i := 0; i < len(a); i++ {
		v |= a[i] ^ b[i]
	}
	return v == 0
}

func (s *server) auth(write bool, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie("pc_session")
		if err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		s.mu.Lock()
		csrf, ok := s.sessions[c.Value]
		s.mu.Unlock()
		if !ok || (write && !constEq(r.Header.Get("X-CSRF"), csrf)) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

// Policy mirrors src/peer/local-policy.ts.
type policy struct {
	SkillWrite *bool `json:"skillWrite,omitempty"`
	AgentAdmin *bool `json:"agentAdmin,omitempty"`
}

func (s *server) readPolicy() policy {
	var p policy
	if b, err := os.ReadFile(filepath.Join(s.dir, "local-policy.json")); err == nil {
		_ = json.Unmarshal(b, &p)
	}
	return p
}

func (s *server) status(w http.ResponseWriter, _ *http.Request) {
	out := map[string]any{"configDir": s.dir, "policy": s.readPolicy()}
	if b, err := os.ReadFile(filepath.Join(s.dir, "peer.json")); err == nil {
		var m map[string]any
		if json.Unmarshal(b, &m) == nil {
			out["pairing"] = map[string]any{ // only the non-secret fields
				"hubBaseUrl": m["hubBaseUrl"], "peerId": m["peerId"], "pairingId": m["pairingId"],
				"ownerAFingerprint": m["ownerAFingerprint"], "state": m["state"],
			}
		}
	}
	_, e1 := os.Stat(filepath.Join(s.dir, "hub.pin"))
	_, e2 := os.Stat(filepath.Join(s.dir, "service.env"))
	out["hubPinned"], out["autostartConfigured"] = e1 == nil, e2 == nil
	writeJSON(w, out)
}

func (s *server) setPolicy(w http.ResponseWriter, r *http.Request) {
	var in policy
	if json.NewDecoder(r.Body).Decode(&in) != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	b, _ := json.MarshalIndent(in, "", "  ")
	tmp := filepath.Join(s.dir, ".local-policy.tmp")
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		http.Error(w, "cannot write policy", http.StatusInternalServerError)
		return
	}
	if err := os.Rename(tmp, filepath.Join(s.dir, "local-policy.json")); err != nil {
		http.Error(w, "cannot write policy", http.StatusInternalServerError)
		return
	}
	slog.Info("local policy changed")
	writeJSON(w, map[string]any{"policy": in, "note": "applies the next time the peer starts"})
}

func (s *server) audit(w http.ResponseWriter, _ *http.Request) {
	b, _ := os.ReadFile(filepath.Join(s.dir, "audit.log"))
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) > 200 {
		lines = lines[len(lines)-200:]
	}
	out := []json.RawMessage{}
	for i := len(lines) - 1; i >= 0; i-- { // newest first
		if lines[i] != "" && json.Valid([]byte(lines[i])) {
			out = append(out, json.RawMessage(lines[i]))
		}
	}
	writeJSON(w, map[string]any{"entries": out})
}
