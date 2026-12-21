package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

const testToken = "owner-token-0123456789"

type fakeHub struct {
	srv  *httptest.Server
	last *http.Request
}

func newFakeHub(t *testing.T, status int, body string) *fakeHub {
	t.Helper()
	f := &fakeHub{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.last = r.Clone(r.Context())
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func testServer(t *testing.T, hubURL string) *server {
	t.Helper()
	hash, err := hashPassword("correct-horse-battery")
	if err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(hubURL)
	s, err := newServer(config{
		BindAddr: "127.0.0.1:8088", HubURL: u, HubToken: testToken, PasswordHash: hash,
		SessionTTL: time.Hour, IdleTTL: time.Hour, MaxFailures: 3, Lockout: time.Minute,
		AllowedHosts: []string{"127.0.0.1:8088"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func do(s *server, method, path, body string, hdr map[string]string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://127.0.0.1:8088"+path, strings.NewReader(body))
	r.RemoteAddr = "127.0.0.1:5555"
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	for _, c := range cookies {
		r.AddCookie(c)
	}
	w := httptest.NewRecorder()
	s.handler().ServeHTTP(w, r)
	return w
}

func login(t *testing.T, s *server) (*http.Cookie, string) {
	t.Helper()
	w := do(s, "POST", "/api/login", `{"password":"correct-horse-battery"}`, map[string]string{"Origin": "http://127.0.0.1:8088"})
	if w.Code != 200 {
		t.Fatalf("login = %d %s", w.Code, w.Body)
	}
	var b struct{ CSRF string }
	_ = json.Unmarshal(w.Body.Bytes(), &b)
	for _, c := range w.Result().Cookies() {
		if c.Name == s.cookie {
			if !c.HttpOnly || c.SameSite != http.SameSiteStrictMode {
				t.Fatalf("cookie flags: %+v", c)
			}
			return c, b.CSRF
		}
	}
	t.Fatal("no session cookie")
	return nil, ""
}

func TestPasswordHashRoundTrip(t *testing.T) {
	h, _ := hashPassword("hunter2-hunter2")
	if !verifyPassword(h, "hunter2-hunter2") || verifyPassword(h, "wrong") || verifyPassword("garbage", "x") {
		t.Fatal("verify mismatch")
	}
}

func TestAPIRequiresSession(t *testing.T) {
	s := testServer(t, newFakeHub(t, 200, `{}`).srv.URL)
	for _, p := range []string{"/api/hub/peers", "/api/hub/config", "/api/hub/peers/p1", "/api/session"} {
		if c := do(s, "GET", p, "", nil).Code; c != 401 {
			t.Errorf("%s = %d, want 401", p, c)
		}
	}
}

func TestLoginRules(t *testing.T) {
	s := testServer(t, newFakeHub(t, 200, `{}`).srv.URL)
	if c := do(s, "POST", "/api/login", `{"password":"correct-horse-battery"}`, nil).Code; c != 403 {
		t.Errorf("no Origin = %d, want 403", c)
	}
	if c := do(s, "POST", "/api/login", `{"password":"correct-horse-battery"}`, map[string]string{"Origin": "http://evil.example"}).Code; c != 403 {
		t.Errorf("foreign Origin = %d, want 403", c)
	}
	bad := func() int {
		return do(s, "POST", "/api/login", `{"password":"nope"}`, map[string]string{"Origin": "http://127.0.0.1:8088"}).Code
	}
	for i := 0; i < 3; i++ {
		if c := bad(); c != 401 {
			t.Fatalf("attempt %d = %d", i, c)
		}
	}
	if c := bad(); c != 429 {
		t.Errorf("lockout = %d, want 429", c)
	}
	// Even the right password is refused while locked out.
	if c := do(s, "POST", "/api/login", `{"password":"correct-horse-battery"}`, map[string]string{"Origin": "http://127.0.0.1:8088"}).Code; c != 429 {
		t.Errorf("locked + correct = %d, want 429", c)
	}
}

func TestHostAllowlist(t *testing.T) {
	s := testServer(t, newFakeHub(t, 200, `{}`).srv.URL)
	r := httptest.NewRequest("GET", "http://evil.example:8088/", nil)
	w := httptest.NewRecorder()
	s.handler().ServeHTTP(w, r)
	if w.Code != 404 {
		t.Fatalf("rebinding host = %d, want 404", w.Code)
	}
}

func TestProxyAddsTokenAndHidesIt(t *testing.T) {
	hub := newFakeHub(t, 200, `{"peers":[]}`)
	s := testServer(t, hub.srv.URL)
	c, _ := login(t, s)
	w := do(s, "GET", "/api/hub/peers", "", map[string]string{"Authorization": "Bearer attacker", "X-Forwarded-For": "1.2.3.4"}, c)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"peers"`) {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if hub.last.Header.Get("Authorization") != "Bearer "+testToken {
		t.Fatalf("hub saw Authorization %q", hub.last.Header.Get("Authorization"))
	}
	if hub.last.Header.Get("X-Forwarded-For") != "" {
		t.Fatal("client headers must not be relayed to the Hub")
	}
	if hub.last.URL.Path != "/v1/peers" || hub.last.Method != "GET" {
		t.Fatalf("hub saw %s %s", hub.last.Method, hub.last.URL.Path)
	}
	if strings.Contains(w.Body.String(), testToken) || strings.Contains(w.Header().Get("Set-Cookie"), testToken) {
		t.Fatal("token leaked to browser")
	}
}

func TestProxyQueryAllowlistAndRoutes(t *testing.T) {
	hub := newFakeHub(t, 200, `{}`)
	s := testServer(t, hub.srv.URL)
	c, _ := login(t, s)
	if code := do(s, "GET", "/api/hub/conversations?limit=5&cursor=abc&status=active", "", nil, c).Code; code != 200 {
		t.Errorf("allowed query = %d", code)
	}
	if hub.last.URL.Query().Get("limit") != "5" {
		t.Errorf("limit not forwarded: %s", hub.last.URL.RawQuery)
	}
	for _, p := range []string{
		"/api/hub/conversations?evil=1", "/api/hub/conversations?limit=1&limit=2", "/api/hub/peers/a%2F..%2Fb", "/api/hub/peers/bad%20id",
	} {
		if code := do(s, "GET", p, "", nil, c).Code; code != 400 && code != 404 {
			t.Errorf("%s = %d, want 400/404", p, code)
		}
	}
	for _, p := range []string{"/api/hub/unknown", "/api/hub/v1/peers", "/api/hub/revoke"} {
		if code := do(s, "GET", p, "", nil, c).Code; code != 404 {
			t.Errorf("%s = %d, want 404", p, code)
		}
	}
	// Write verbs never reach the Hub.
	hub.last = nil
	for _, m := range []string{"POST", "PUT", "DELETE", "PATCH"} {
		if code := do(s, m, "/api/hub/peers", "{}", nil, c).Code; code == 200 {
			t.Errorf("%s accepted", m)
		}
	}
	if hub.last != nil {
		t.Fatal("a non-GET request reached the Hub")
	}
}

func TestHubAuthFailureIsNotALogout(t *testing.T) {
	s := testServer(t, newFakeHub(t, 401, `{"title":"nope"}`).srv.URL)
	c, _ := login(t, s)
	if code := do(s, "GET", "/api/hub/peers", "", nil, c).Code; code != 502 {
		t.Fatalf("hub 401 mapped to %d, want 502", code)
	}
}

func TestLogoutNeedsCSRFAndKillsSession(t *testing.T) {
	s := testServer(t, newFakeHub(t, 200, `{}`).srv.URL)
	c, csrf := login(t, s)
	if code := do(s, "POST", "/api/logout", "", nil, c).Code; code != 403 {
		t.Fatalf("logout without csrf = %d", code)
	}
	if code := do(s, "POST", "/api/logout", "", map[string]string{"X-CSRF-Token": csrf}, c).Code; code != 200 {
		t.Fatalf("logout = %d", code)
	}
	if code := do(s, "GET", "/api/hub/peers", "", nil, c).Code; code != 401 {
		t.Fatalf("session survived logout: %d", code)
	}
}

func TestSessionExpiry(t *testing.T) {
	s := testServer(t, newFakeHub(t, 200, `{}`).srv.URL)
	c, _ := login(t, s)
	now := time.Now()
	s.sess.now = func() time.Time { return now.Add(2 * time.Hour) }
	if code := do(s, "GET", "/api/session", "", nil, c).Code; code != 401 {
		t.Fatalf("expired session = %d", code)
	}
}

func TestSecurityHeadersAndStatic(t *testing.T) {
	s := testServer(t, newFakeHub(t, 200, `{}`).srv.URL)
	w := do(s, "GET", "/", "", nil)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "SuperLink Admin") {
		t.Fatalf("index = %d", w.Code)
	}
	csp := w.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "default-src 'none'") || strings.Contains(csp, "unsafe-inline") || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("headers: csp=%q", csp)
	}
	if strings.Contains(w.Body.String(), "<script>") {
		t.Fatal("inline script would be blocked by CSP")
	}
}

func TestConfigValidation(t *testing.T) {
	hash, _ := hashPassword("correct-horse-battery")
	base := map[string]string{
		"DASH_HUB_URL": "https://hub:9443", "DASH_HUB_TOKEN": testToken, "DASH_PASSWORD_HASH": hash,
		"DASH_HUB_CLIENT_CERT_FILE": "c.pem", "DASH_HUB_CLIENT_KEY_FILE": "c.key",
	}
	cases := []struct {
		name string
		env  map[string]string
		want string
	}{
		{"ok", nil, ""},
		{"https hub without client cert", map[string]string{"DASH_HUB_CLIENT_CERT_FILE": "", "DASH_HUB_CLIENT_KEY_FILE": ""}, "mTLS client certificate"},
		{"plain hub non-loopback", map[string]string{"DASH_HUB_URL": "http://hub:9443"}, "https"},
		{"plain hub loopback ok", map[string]string{"DASH_HUB_URL": "http://127.0.0.1:9443"}, ""},
		{"no token", map[string]string{"DASH_HUB_TOKEN": "short"}, "DASH_HUB_TOKEN"},
		{"bad hash", map[string]string{"DASH_PASSWORD_HASH": "x"}, "DASH_PASSWORD_HASH"},
		{"public bind without tls", map[string]string{"DASH_BIND_ADDR": "0.0.0.0:8088", "DASH_ALLOWED_HOSTS": "d:8088"}, "requires TLS"},
		{"public bind without hosts", map[string]string{"DASH_BIND_ADDR": "0.0.0.0:8088", "DASH_TLS_CERT_FILE": "c", "DASH_TLS_KEY_FILE": "k"}, "DASH_ALLOWED_HOSTS"},
		{"cert without key", map[string]string{"DASH_TLS_CERT_FILE": "c"}, "set together"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, k := range []string{"DASH_HUB_URL", "DASH_HUB_TOKEN", "DASH_PASSWORD_HASH", "DASH_BIND_ADDR", "DASH_ALLOWED_HOSTS", "DASH_TLS_CERT_FILE", "DASH_TLS_KEY_FILE", "DASH_HUB_CLIENT_CERT_FILE", "DASH_HUB_CLIENT_KEY_FILE"} {
				t.Setenv(k, "")
			}
			for k, v := range base {
				t.Setenv(k, v)
			}
			for k, v := range tc.env {
				t.Setenv(k, v)
			}
			_, err := loadConfig()
			switch {
			case tc.want == "" && err != nil:
				t.Fatalf("unexpected: %v", err)
			case tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)):
				t.Fatalf("got %v, want %q", err, tc.want)
			}
		})
	}
}

func TestParallelGuessesCannotBypassLockout(t *testing.T) {
	s := testServer(t, newFakeHub(t, 200, `{}`).srv.URL)
	s.verify = make(chan struct{}, 100)
	ok := 0
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i := 0; i < 30; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := do(s, "POST", "/api/login", `{"password":"nope"}`, map[string]string{"Origin": "http://127.0.0.1:8088"})
			if w.Code == 401 {
				mu.Lock()
				ok++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if ok != 3 { // MaxFailures in testServer
		t.Fatalf("%d guesses were evaluated, want exactly 3", ok)
	}
}

func TestHealthNotificationsAreProxiedReadOnly(t *testing.T) {
	body := `{"issues":[],"open":0,"unacked":0}`
	hub := newFakeHub(t, 200, body)
	s := testServer(t, hub.srv.URL)
	if c := do(s, "GET", "/api/hub/health", "", nil).Code; c != 401 {
		t.Fatalf("no session = %d, want 401", c)
	}
	ck, _ := login(t, s)
	w := do(s, "GET", "/api/hub/health", "", nil, ck)
	if w.Code != 200 || hub.last == nil || hub.last.URL.Path != "/v1/health" || hub.last.Method != "GET" {
		t.Fatalf("health read = %d, upstream %v", w.Code, hub.last)
	}
}

func TestLinksAreProxiedReadOnly(t *testing.T) {
	hub := newFakeHub(t, 200, `{"links":[]}`)
	s := testServer(t, hub.srv.URL)
	if c := do(s, "GET", "/api/hub/links", "", nil).Code; c != 401 {
		t.Fatalf("no session = %d, want 401", c)
	}
	ck, _ := login(t, s)
	w := do(s, "GET", "/api/hub/links", "", nil, ck)
	if w.Code != 200 || hub.last == nil || hub.last.URL.Path != "/v1/links" || hub.last.Method != "GET" {
		t.Fatalf("links read = %d, upstream %v", w.Code, hub.last)
	}
}
