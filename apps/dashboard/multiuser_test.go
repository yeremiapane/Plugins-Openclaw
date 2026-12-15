package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const adminPW = "correct-horse-battery"

func userServer(t *testing.T, hubURL string, managed bool) (*server, ed25519.PublicKey) {
	t.Helper()
	keyFile := filepath.Join(t.TempDir(), "dash.key")
	pub, err := genKey(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	hash, _ := hashPassword(adminPW)
	u, _ := url.Parse(hubURL)
	c := config{
		BindAddr: "127.0.0.1:8088", HubURL: u, HubToken: testToken, PasswordHash: hash, SignKeyFile: keyFile,
		AdminUser: "admin", SessionTTL: time.Hour, IdleTTL: time.Hour, MaxFailures: 50, Lockout: time.Minute,
		AllowedHosts: []string{"127.0.0.1:8088"},
	}
	if managed {
		c.UsersFile = filepath.Join(t.TempDir(), "users.json")
	}
	s, err := newServer(c)
	if err != nil {
		t.Fatal(err)
	}
	s.writes.max = 1000
	raw, _ := base64.RawURLEncoding.DecodeString(pub)
	return s, ed25519.PublicKey(raw)
}

type sess struct {
	ck   *http.Cookie
	csrf string
}

func loginAs(t *testing.T, s *server, name, pw string) (sess, int) {
	t.Helper()
	w := do(s, "POST", "/api/login", `{"username":"`+name+`","password":"`+pw+`"}`, map[string]string{"Origin": "http://127.0.0.1:8088"})
	if w.Code != 200 {
		return sess{}, w.Code
	}
	var b struct{ CSRF string }
	_ = json.Unmarshal(w.Body.Bytes(), &b)
	for _, c := range w.Result().Cookies() {
		if c.Name == s.cookie {
			return sess{c, b.CSRF}, 200
		}
	}
	t.Fatal("no cookie")
	return sess{}, 0
}

func (x sess) post(s *server, path, body string) *httptest.ResponseRecorder {
	return post(s, path, body, x.csrf, x.ck, true)
}

func (x sess) req(s *server, method, path, body string) *httptest.ResponseRecorder {
	return do(s, method, path, body, map[string]string{"Content-Type": "application/json", "X-CSRF-Token": x.csrf, "Origin": "http://127.0.0.1:8088"}, x.ck)
}

func mustLogin(t *testing.T, s *server, name, pw string) sess {
	t.Helper()
	x, code := loginAs(t, s, name, pw)
	if code != 200 {
		t.Fatalf("login %s = %d", name, code)
	}
	return x
}

func TestAdminManagesUsersAndRolesAreEnforced(t *testing.T) {
	hub, calls := writeHub(t, 200, "{}")
	s, _ := userServer(t, hub.URL, true)
	adm := mustLogin(t, s, "admin", adminPW)

	for _, c := range []struct{ name, role string }{{"sari", "operator"}, {"budi", "viewer"}} {
		w := adm.post(s, "/api/users", `{"username":"`+c.name+`","password":"another-long-password","role":"`+c.role+`","current":"`+adminPW+`"}`)
		if w.Code != 201 {
			t.Fatalf("add %s = %d %s", c.name, w.Code, w.Body)
		}
		if strings.Contains(w.Body.String(), "hash") {
			t.Fatal("password hash leaked in the user view")
		}
	}
	if w := adm.post(s, "/api/users", `{"username":"sari","password":"another-long-password","role":"viewer","current":"`+adminPW+`"}`); w.Code != 409 {
		t.Fatalf("duplicate = %d", w.Code)
	}
	if w := adm.post(s, "/api/users", `{"username":"x1y2z3","password":"short","role":"viewer"}`); w.Code != 400 {
		t.Fatalf("short password = %d", w.Code)
	}
	if w := adm.post(s, "/api/users", `{"username":"x1y2z3","password":"another-long-password","role":"root"}`); w.Code != 400 {
		t.Fatalf("bad role = %d", w.Code)
	}

	op := mustLogin(t, s, "sari", "another-long-password")
	vw := mustLogin(t, s, "budi", "another-long-password")

	// viewer: reads yes, writes no
	if w := do(s, "GET", "/api/hub/peers", "", nil, vw.ck); w.Code == 401 || w.Code == 403 {
		t.Fatalf("viewer read = %d", w.Code)
	}
	before := len(*calls)
	if w := vw.post(s, "/api/hub/invites", `{"label":"x"}`); w.Code != 403 {
		t.Fatalf("viewer write = %d", w.Code)
	}
	// operator: writes yes, user admin / approve no
	if w := op.post(s, "/api/hub/invites", `{"label":"x"}`); w.Code != 200 {
		t.Fatalf("operator write = %d %s", w.Code, w.Body)
	}
	if len(*calls) != before+1 {
		t.Fatalf("hub calls = %d, only the operator's write should reach the hub", len(*calls)-before)
	}
	if w := do(s, "GET", "/api/users", "", nil, op.ck); w.Code != 403 {
		t.Fatalf("operator list users = %d", w.Code)
	}
	if w := op.post(s, "/api/users", `{"username":"evil01","password":"another-long-password","role":"admin"}`); w.Code != 403 {
		t.Fatalf("operator add user = %d", w.Code)
	}
	if w := op.post(s, "/api/hub/pairings/p1/approve", `{"fingerprint":"f","password":"x"}`); w.Code != 403 {
		t.Fatalf("operator approve = %d", w.Code)
	}

	// permanent peer delete is admin-only; revoking an invite is operator-level
	if w := op.post(s, "/api/hub/peers/peer_abc/purge", `{"reason":"x"}`); w.Code != 403 {
		t.Fatalf("operator purge = %d", w.Code)
	}
	if w := adm.post(s, "/api/hub/peers/peer_abc/purge", `{"reason":"x"}`); w.Code != 200 {
		t.Fatalf("admin purge = %d %s", w.Code, w.Body)
	}
	if w := op.post(s, "/api/hub/invites/inv_abc/revoke", `{"reason":"x"}`); w.Code != 200 {
		t.Fatalf("operator invite revoke = %d %s", w.Code, w.Body)
	}

	// code-running skill ops are admin-only; an operator is refused before anything is queued
	for _, body := range []string{
		`{"op":"install","skill":"x","agentId":"a","content":"https://example.com/s"}`,
		`{"op":"config-raw-put","skill":"config","agentId":"a","content":"{}"}`,
		`{"op":"agent-delete","skill":"agent","agentId":"a","content":"{}"}`,
		`{"op":"ext-act","skill":"ext","agentId":"a","content":"{}"}`,
	} {
		if w := op.post(s, "/api/hub/skills", body); w.Code != 403 {
			t.Fatalf("operator %s = %d", body, w.Code)
		}
	}

	// demotion bites on the SAME live session
	if w := adm.post(s, "/api/users/sari/role", `{"role":"viewer","current":"`+adminPW+`"}`); w.Code != 200 {
		t.Fatalf("demote = %d %s", w.Code, w.Body)
	}
	if w := op.post(s, "/api/hub/invites", `{"label":"x"}`); w.Code != 403 {
		t.Fatalf("demoted operator still writes: %d", w.Code)
	}

	// disable ends the session at once and blocks new logins
	if w := adm.post(s, "/api/users/budi/disabled", `{"disabled":true,"current":"`+adminPW+`"}`); w.Code != 200 {
		t.Fatalf("disable = %d", w.Code)
	}
	if w := do(s, "GET", "/api/hub/peers", "", nil, vw.ck); w.Code != 401 {
		t.Fatalf("disabled user's session = %d, want 401", w.Code)
	}
	if _, code := loginAs(t, s, "budi", "another-long-password"); code != 401 {
		t.Fatalf("disabled login = %d", code)
	}

	// disable and delete need the admin's password again
	if w := adm.post(s, "/api/users/sari/disabled", `{"disabled":true}`); w.Code != 400 {
		t.Fatalf("disable without password = %d", w.Code)
	}
	if w := adm.req(s, "DELETE", "/api/users/sari", `{}`); w.Code != 400 {
		t.Fatalf("delete without password = %d", w.Code)
	}

	// delete
	if w := adm.req(s, "DELETE", "/api/users/sari", `{"current":"`+adminPW+`"}`); w.Code != 200 {
		t.Fatalf("delete = %d", w.Code)
	}
	if w := do(s, "GET", "/api/session", "", nil, op.ck); w.Code != 401 {
		t.Fatalf("deleted user's session = %d", w.Code)
	}
}

func TestUserAdminGuards(t *testing.T) {
	hub, _ := writeHub(t, 200, "{}")
	s, _ := userServer(t, hub.URL, true)
	adm := mustLogin(t, s, "admin", adminPW)
	if w := adm.post(s, "/api/users/admin/role", `{"role":"viewer"}`); w.Code != 409 {
		t.Fatalf("self role = %d", w.Code)
	}
	if w := adm.post(s, "/api/users/admin/disabled", `{"disabled":true}`); w.Code != 409 {
		t.Fatalf("self disable = %d", w.Code)
	}
	if w := adm.req(s, "DELETE", "/api/users/admin", ""); w.Code != 409 {
		t.Fatalf("self delete = %d", w.Code)
	}
	// no origin / no csrf / unauthenticated
	if w := post(s, "/api/users", `{"username":"abc","password":"another-long-password","role":"viewer"}`, adm.csrf, adm.ck, false); w.Code != 403 {
		t.Fatalf("no origin = %d", w.Code)
	}
	if w := post(s, "/api/users", `{"username":"abc","password":"another-long-password","role":"viewer"}`, "bad", adm.ck, true); w.Code != 403 {
		t.Fatalf("bad csrf = %d", w.Code)
	}
	if w := do(s, "GET", "/api/users", "", nil); w.Code != 401 {
		t.Fatalf("anon = %d", w.Code)
	}
	if w := adm.post(s, "/api/users", `{"username":"abc","password":"another-long-password","role":"viewer","extra":1}`); w.Code != 400 {
		t.Fatalf("unknown field = %d", w.Code)
	}
}

func TestLoginUnknownUserAndStaticMode(t *testing.T) {
	hub, _ := writeHub(t, 200, "{}")
	s, _ := userServer(t, hub.URL, false)
	if _, code := loginAs(t, s, "nobody", adminPW); code != 401 {
		t.Fatalf("unknown user = %d", code)
	}
	if _, code := loginAs(t, s, "admin", "wrong-password-xx"); code != 401 {
		t.Fatalf("wrong pw = %d", code)
	}
	// legacy body without a username still logs the bootstrap admin in
	w := do(s, "POST", "/api/login", `{"password":"`+adminPW+`"}`, map[string]string{"Origin": "http://127.0.0.1:8088"})
	if w.Code != 200 {
		t.Fatalf("legacy login = %d", w.Code)
	}
	adm := mustLogin(t, s, "admin", adminPW)
	if w := adm.post(s, "/api/users", `{"username":"abc","password":"another-long-password","role":"viewer","current":"`+adminPW+`"}`); w.Code != 409 {
		t.Fatalf("static mode must refuse user creation: %d", w.Code)
	}
}

func TestPasswordChangeKeepsCurrentSessionOnly(t *testing.T) {
	hub, _ := writeHub(t, 200, "{}")
	s, _ := userServer(t, hub.URL, true)
	a1 := mustLogin(t, s, "admin", adminPW)
	a2 := mustLogin(t, s, "admin", adminPW)
	if w := a1.post(s, "/api/me/password", `{"current":"wrong-password-xx","password":"brand-new-password"}`); w.Code != 403 {
		t.Fatalf("wrong current = %d", w.Code)
	}
	if w := a1.post(s, "/api/me/password", `{"current":"`+adminPW+`","password":"brand-new-password"}`); w.Code != 200 {
		t.Fatalf("change = %d %s", w.Code, w.Body)
	}
	if w := do(s, "GET", "/api/session", "", nil, a1.ck); w.Code != 200 {
		t.Fatalf("current session = %d", w.Code)
	}
	if w := do(s, "GET", "/api/session", "", nil, a2.ck); w.Code != 401 {
		t.Fatalf("other session must die: %d", w.Code)
	}
	if _, code := loginAs(t, s, "admin", adminPW); code != 401 {
		t.Fatal("old password still works")
	}
	mustLogin(t, s, "admin", "brand-new-password")
}

// ---- approve ----

type approveHub struct {
	srv      *httptest.Server
	state    string
	posted   map[string]json.RawMessage
	postPath string
	gets     int
}

func newApproveHub(t *testing.T, state string) *approveHub {
	h := &approveHub{state: state}
	h.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet && r.URL.Path == "/v1/pairings/pair_1" {
			h.gets++
			_, _ = w.Write([]byte(`{"pairingId":"pair_1","inviteId":"inv_1","peerId":"peer_1","state":"` + h.state + `",` +
				`"ownerAFingerprint":"AAAA","peerBFingerprint":"BBBB","verificationNonceHash":"0a0b","expiresAt":"2027-01-02T03:04:05Z","createdAt":"2027-01-01T00:00:00Z"}`))
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/v1/pairings/pair_1/approve-owner" {
			b, _ := io.ReadAll(r.Body)
			h.postPath = r.URL.Path
			_ = json.Unmarshal(b, &h.posted)
			_, _ = w.Write([]byte(`{"peerId":"peer_1","status":"active"}`))
			return
		}
		w.WriteHeader(404)
	}))
	t.Cleanup(h.srv.Close)
	return h
}

func TestApproveSignsAndChecksFingerprintAndPassword(t *testing.T) {
	h := newApproveHub(t, "pending_a_approval")
	s, pub := userServer(t, h.srv.URL, true)
	adm := mustLogin(t, s, "admin", adminPW)

	// wrong password -> 403, hub untouched
	if w := adm.post(s, "/api/hub/pairings/pair_1/approve", `{"fingerprint":"BBBB","password":"wrong-password-xx"}`); w.Code != 403 || h.gets != 0 {
		t.Fatalf("wrong password = %d (gets %d)", w.Code, h.gets)
	}
	// wrong fingerprint -> 409, nothing posted
	if w := adm.post(s, "/api/hub/pairings/pair_1/approve", `{"fingerprint":"CCCC","password":"`+adminPW+`"}`); w.Code != 409 || h.posted != nil {
		t.Fatalf("fingerprint mismatch = %d posted=%v", w.Code, h.posted)
	}
	// correct
	w := adm.post(s, "/api/hub/pairings/pair_1/approve", `{"fingerprint":"BBBB","password":"`+adminPW+`"}`)
	if w.Code != 200 {
		t.Fatalf("approve = %d %s", w.Code, w.Body)
	}
	var fp, sigB string
	_ = json.Unmarshal(h.posted["expectedBFingerprint"], &fp)
	_ = json.Unmarshal(h.posted["signature"], &sigB)
	if fp != "BBBB" {
		t.Fatalf("expectedBFingerprint = %q", fp)
	}
	sig, err := base64.RawURLEncoding.DecodeString(sigB)
	if err != nil {
		t.Fatal(err)
	}
	exp := time.Date(2027, 1, 2, 3, 4, 5, 0, time.UTC).Unix()
	msg := approvalMessage("pair_1", "inv_1", "AAAA", "BBBB", "0a0b", exp, "OWNER_A")
	if !ed25519.Verify(pub, msg, sig) {
		t.Fatal("approval signature does not verify with the dashboard key over the canonical message")
	}
	var proof guardProof
	if err := json.Unmarshal(h.posted["liveGuard"], &proof); err != nil || proof.Signature == "" {
		t.Fatal("missing live-guard proof")
	}
	n, _ := base64.RawURLEncoding.DecodeString(proof.Nonce)
	gs, _ := base64.RawURLEncoding.DecodeString(proof.Signature)
	if !ed25519.Verify(pub, guardMessage("pairing.approve", "pair_1", n, proof.IssuedAt), gs) {
		t.Fatal("live-guard proof is not bound to pairing.approve + pairing id")
	}
}

func TestApproveRefusesWrongState(t *testing.T) {
	h := newApproveHub(t, "pending_b_approval")
	s, _ := userServer(t, h.srv.URL, true)
	adm := mustLogin(t, s, "admin", adminPW)
	if w := adm.post(s, "/api/hub/pairings/pair_1/approve", `{"fingerprint":"BBBB","password":"`+adminPW+`"}`); w.Code != 409 || h.posted != nil {
		t.Fatalf("wrong state = %d posted=%v", w.Code, h.posted)
	}
}

// The golden vector is shared with the Hub and the TS plugin: all three must
// build the identical approval bytes and (deterministic Ed25519) signature.
func TestApprovalMessageMatchesContractVector(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "contract", "vectors", "enrollment.json"))
	if err != nil {
		t.Skip("contract vectors not available: ", err)
	}
	var v struct {
		Approval struct {
			PairingID, InviteID, OwnerAFingerprint, PeerBFingerprint string
			OwnerASeedHex, VerificationNonceHashHex                  string
			ExpiresAtUnix                                            int64
			OwnerA                                                   struct{ MessageHex, SignatureHex string }
		}
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	a := v.Approval
	msg := approvalMessage(a.PairingID, a.InviteID, a.OwnerAFingerprint, a.PeerBFingerprint, a.VerificationNonceHashHex, a.ExpiresAtUnix, "OWNER_A")
	if hex.EncodeToString(msg) != a.OwnerA.MessageHex {
		t.Fatalf("approval message drifted from the Hub contract:\n%x\n%s", msg, a.OwnerA.MessageHex)
	}
	seed, _ := hex.DecodeString(a.OwnerASeedHex)
	sig := ed25519.Sign(ed25519.NewKeyFromSeed(seed), msg)
	if hex.EncodeToString(sig) != a.OwnerA.SignatureHex {
		t.Fatal("signature mismatch with the contract vector")
	}
}

func TestUserAdminNeedsStepUp(t *testing.T) {
	s, _ := userServer(t, "http://unused", true)
	adm := mustLogin(t, s, "admin", adminPW)
	body := `{"username":"mallory","password":"another-long-password","role":"admin"`
	if w := adm.post(s, "/api/users", body+`}`); w.Code != 400 {
		t.Fatalf("add without password = %d", w.Code)
	}
	if w := adm.post(s, "/api/users", body+`,"current":"wrong-password-xx"}`); w.Code != 403 {
		t.Fatalf("add with wrong password = %d", w.Code)
	}
	if _, ok := s.users.get("mallory"); ok {
		t.Fatal("user created without step-up")
	}
	if w := adm.post(s, "/api/users", body+`,"current":"`+adminPW+`"}`); w.Code != 201 {
		t.Fatalf("add = %d", w.Code)
	}
	if w := adm.post(s, "/api/users/mallory/password", `{"password":"brand-new-password"}`); w.Code != 400 {
		t.Fatalf("reset without password = %d", w.Code)
	}
	if w := adm.post(s, "/api/users/mallory/role", `{"role":"viewer"}`); w.Code != 400 {
		t.Fatalf("role without password = %d", w.Code)
	}
	if w := adm.post(s, "/api/users/admin/password", `{"password":"brand-new-password","current":"`+adminPW+`"}`); w.Code != 409 {
		t.Fatalf("self reset via admin route = %d", w.Code)
	}
}

func TestLoginLockoutIsPerAccount(t *testing.T) {
	s, _ := userServer(t, "http://unused", true)
	s.sess.maxFail = 4
	adm := mustLogin(t, s, "admin", adminPW)
	adm.post(s, "/api/users", `{"username":"viewer1","password":"another-long-password","role":"viewer","current":"`+adminPW+`"}`)
	// Guess admin's password, then log in successfully as another account:
	// that success must not reset the admin account's counter.
	for i := 0; i < 3; i++ {
		loginAs(t, s, "admin", "wrong-password-"+string(rune('a'+i)))
		mustLogin(t, s, "viewer1", "another-long-password")
	}
	loginAs(t, s, "admin", "wrong-password-z")
	if _, code := loginAs(t, s, "admin", adminPW); code != 429 {
		t.Fatalf("admin not locked after repeated failures: %d", code)
	}
}

func TestConversationDetailMetadataForAllRolesContentForAdminOnly(t *testing.T) {
	var queries []string
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		queries = append(queries, r.URL.Path+"?"+r.URL.RawQuery)
		_, _ = w.Write([]byte("{}"))
	}))
	t.Cleanup(hub.Close)
	s, _ := userServer(t, hub.URL, true)
	adm := mustLogin(t, s, "admin", adminPW)
	for _, c := range []struct{ name, role string }{{"sari", "operator"}, {"budi", "viewer"}} {
		if w := adm.post(s, "/api/users", `{"username":"`+c.name+`","password":"another-long-password","role":"`+c.role+`","current":"`+adminPW+`"}`); w.Code != 201 {
			t.Fatalf("add %s = %d", c.name, w.Code)
		}
	}
	vw := mustLogin(t, s, "budi", "another-long-password")
	op := mustLogin(t, s, "sari", "another-long-password")

	if w := do(s, "GET", "/api/hub/conversations/conv_1", "", nil, vw.ck); w.Code != 200 {
		t.Fatalf("viewer metadata = %d", w.Code)
	}
	if w := do(s, "GET", "/api/hub/conversations/conv_1?content=1", "", nil, vw.ck); w.Code != 400 {
		t.Fatalf("browser-chosen content flag = %d, want 400", w.Code)
	}
	for _, c := range []sess{vw, op} {
		if w := do(s, "GET", "/api/hub/conversations/conv_1/content", "", nil, c.ck); w.Code != 403 {
			t.Fatalf("non-admin content = %d, want 403", w.Code)
		}
	}
	if w := do(s, "GET", "/api/hub/conversations/conv_1/content", "", nil, adm.ck); w.Code != 200 {
		t.Fatalf("admin content = %d", w.Code)
	}
	want := []string{"/v1/conversations/conv_1?", "/v1/conversations/conv_1?content=1"}
	if len(queries) != 2 || queries[0] != want[0] || queries[1] != want[1] {
		t.Fatalf("upstream calls = %v, want %v", queries, want)
	}
}

func TestIdleTimeoutSettingAdminOnlyValidatedAndPersisted(t *testing.T) {
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("{}")) }))
	t.Cleanup(hub.Close)
	s, _ := userServer(t, hub.URL, true)
	adm := mustLogin(t, s, "admin", adminPW)
	if w := adm.post(s, "/api/users", `{"username":"budi","password":"another-long-password","role":"operator","current":"`+adminPW+`"}`); w.Code != 201 {
		t.Fatalf("add = %d", w.Code)
	}
	op := mustLogin(t, s, "budi", "another-long-password")
	if w := op.post(s, "/api/settings/dashboard", `{"idleMinutes":30,"current":"another-long-password"}`); w.Code != 403 {
		t.Fatalf("operator = %d, want 403", w.Code)
	}
	for _, body := range []string{`{"idleMinutes":1,"current":"` + adminPW + `"}`, `{"idleMinutes":100000,"current":"` + adminPW + `"}`} {
		if w := adm.post(s, "/api/settings/dashboard", body); w.Code != 400 {
			t.Fatalf("out of range %s = %d, want 400", body, w.Code)
		}
	}
	if w := adm.post(s, "/api/settings/dashboard", `{"idleMinutes":30,"current":"wrong-password-here"}`); w.Code != 403 {
		t.Fatalf("wrong password = %d, want 403", w.Code)
	}
	if w := adm.post(s, "/api/settings/dashboard", `{"idleMinutes":45,"current":"`+adminPW+`"}`); w.Code != 200 {
		t.Fatalf("save = %d", w.Code)
	}
	if got := s.sess.idleTTL(); got != 45*time.Minute {
		t.Fatalf("idle = %v, want 45m", got)
	}
	s.loadDashSettings() // what a restart does
	if got := s.sess.idleTTL(); got != 45*time.Minute {
		t.Fatalf("reloaded idle = %v", got)
	}
}
