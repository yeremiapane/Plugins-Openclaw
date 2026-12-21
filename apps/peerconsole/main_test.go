package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func newTestServer(t *testing.T) (*server, http.Handler) {
	t.Helper()
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "peer.json"), []byte(`{"hubBaseUrl":"https://h","peerId":"p1","pairingId":"x","ownerAFingerprint":"AA","state":"active","secret":"LEAK"}`), 0o600)
	os.WriteFile(filepath.Join(dir, "audit.log"), []byte("{\"ts\":\"1\",\"event\":\"QUESTION\",\"ok\":true}\n{\"ts\":\"2\",\"event\":\"QUESTION\",\"ok\":false}\n"), 0o600)
	s := &server{dir: dir, code: "right-code", sessions: map[string]string{}}
	return s, s.handler(allowedHosts("8099"))
}

func do(h http.Handler, method, path, body, host string, hdr map[string]string, cookie *http.Cookie) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Host = host
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	if cookie != nil {
		r.AddCookie(cookie)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func login(t *testing.T, h http.Handler) (*http.Cookie, string) {
	w := do(h, "POST", "/api/login", `{"code":"right-code"}`, "localhost:8099", nil, nil)
	if w.Code != 200 {
		t.Fatalf("login %d", w.Code)
	}
	var o struct{ Csrf string }
	json.Unmarshal(w.Body.Bytes(), &o)
	return w.Result().Cookies()[0], o.Csrf
}

func TestAuthRequiredAndHostChecked(t *testing.T) {
	_, h := newTestServer(t)
	if w := do(h, "GET", "/api/status", "", "localhost:8099", nil, nil); w.Code != 401 {
		t.Fatalf("status without session = %d", w.Code)
	}
	if w := do(h, "GET", "/", "", "evil.example:8099", nil, nil); w.Code != 404 {
		t.Fatalf("foreign host = %d", w.Code)
	}
	if w := do(h, "POST", "/api/login", `{"code":"nope"}`, "localhost:8099", nil, nil); w.Code != 401 {
		t.Fatalf("wrong code = %d", w.Code)
	}
}

func TestStatusHidesUnknownFields(t *testing.T) {
	_, h := newTestServer(t)
	c, _ := login(t, h)
	w := do(h, "GET", "/api/status", "", "localhost:8099", nil, c)
	if w.Code != 200 || strings.Contains(w.Body.String(), "LEAK") || !strings.Contains(w.Body.String(), `"peerId":"p1"`) {
		t.Fatalf("status %d %s", w.Code, w.Body.String())
	}
}

func TestPolicyNeedsCSRFAndPersists(t *testing.T) {
	s, h := newTestServer(t)
	c, csrf := login(t, h)
	if w := do(h, "POST", "/api/policy", `{"skillWrite":false}`, "localhost:8099", nil, c); w.Code != 401 {
		t.Fatalf("no csrf = %d", w.Code)
	}
	if w := do(h, "POST", "/api/policy", `{"skillWrite":false}`, "localhost:8099", map[string]string{"X-CSRF": csrf, "Origin": "http://evil.example"}, c); w.Code != 403 {
		t.Fatalf("foreign origin = %d", w.Code)
	}
	if w := do(h, "POST", "/api/policy", `{"skillWrite":false,"agentAdmin":true}`, "localhost:8099", map[string]string{"X-CSRF": csrf, "Origin": "http://localhost:8099"}, c); w.Code != 200 {
		t.Fatalf("policy = %d", w.Code)
	}
	p := s.readPolicy()
	if p.SkillWrite == nil || *p.SkillWrite || p.AgentAdmin == nil || !*p.AgentAdmin {
		t.Fatalf("policy not saved: %+v", p)
	}
}

func TestAuditNewestFirstAndLockout(t *testing.T) {
	_, h := newTestServer(t)
	c, _ := login(t, h)
	w := do(h, "GET", "/api/audit", "", "localhost:8099", nil, c)
	if !strings.Contains(w.Body.String(), `"ts":"2"`) || strings.Index(w.Body.String(), `"ts":"2"`) > strings.Index(w.Body.String(), `"ts":"1"`) {
		t.Fatalf("order: %s", w.Body.String())
	}
	for i := 0; i < 5; i++ {
		do(h, "POST", "/api/login", `{"code":"bad"}`, "localhost:8099", nil, nil)
	}
	if w := do(h, "POST", "/api/login", `{"code":"still-wrong"}`, "localhost:8099", nil, nil); w.Code != 429 {
		t.Fatalf("lockout = %d", w.Code)
	}
	if w := do(h, "POST", "/api/login", `{"code":"right-code"}`, "localhost:8099", nil, nil); w.Code != 200 {
		t.Fatalf("the right code must still open the console, got %d", w.Code)
	}
}

func TestRefusesNonLoopback(t *testing.T) {
	if isLoopback("0.0.0.0") || !isLoopback("127.0.0.1") || !isLoopback("::1") {
		t.Fatal("loopback check")
	}
}
