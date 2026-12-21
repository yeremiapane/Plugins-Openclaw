package main

import (
	"crypto/ed25519"
	"encoding/base64"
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

type hubCall struct {
	method, path, auth, ctype string
	body                      map[string]json.RawMessage
}

// writeHub records every request and answers with a fixed status.
func writeHub(t *testing.T, status int, reply string) (*httptest.Server, *[]hubCall) {
	t.Helper()
	var calls []hubCall
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		c := hubCall{method: r.Method, path: r.URL.Path, auth: r.Header.Get("Authorization"), ctype: r.Header.Get("Content-Type")}
		_ = json.Unmarshal(b, &c.body)
		calls = append(calls, c)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(reply))
	}))
	t.Cleanup(srv.Close)
	return srv, &calls
}

func writeServer(t *testing.T, hubURL string) (*server, ed25519.PublicKey) {
	t.Helper()
	keyFile := filepath.Join(t.TempDir(), "dash.key")
	pub, err := genKey(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	hash, _ := hashPassword("correct-horse-battery")
	u, _ := url.Parse(hubURL)
	s, err := newServer(config{
		BindAddr: "127.0.0.1:8088", HubURL: u, HubToken: testToken, PasswordHash: hash, SignKeyFile: keyFile,
		SessionTTL: time.Hour, IdleTTL: time.Hour, MaxFailures: 3, Lockout: time.Minute,
		AllowedHosts: []string{"127.0.0.1:8088"},
	})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := base64.RawURLEncoding.DecodeString(pub)
	return s, ed25519.PublicKey(raw)
}

func post(s *server, path, body, csrf string, ck *http.Cookie, origin bool) *httptest.ResponseRecorder {
	h := map[string]string{"Content-Type": "application/json", "X-CSRF-Token": csrf}
	if origin {
		h["Origin"] = "http://127.0.0.1:8088"
	}
	return do(s, "POST", path, body, h, ck)
}

func TestGuardMessageGolden(t *testing.T) {
	// Must equal the Hub's auth.GuardMessage output for the same inputs.
	got := string(guardMessage("peer.revoke", "peer_1", []byte("0123456789abcdef"), 1700000000))
	want := "openclaw-superlink:live-guard:v1\npeer.revoke\npeer_1\nMDEyMzQ1Njc4OWFiY2RlZg\n1700000000"
	if got != want {
		t.Fatalf("message drifted from the Hub contract:\n%q\n%q", got, want)
	}
}

func TestReadOnlyWithoutKey(t *testing.T) {
	hub, calls := writeHub(t, 200, "{}")
	s := testServer(t, hub.URL)
	ck, csrf := login(t, s)
	for _, p := range []string{"/api/hub/invites", "/api/hub/peers/p1/revoke", "/api/hub/peers/p1/description", "/api/hub/pairings/x/reject", "/api/hub/policy", "/api/hub/edge"} {
		if w := post(s, p, `{"label":"x"}`, csrf, ck, true); w.Code < 400 {
			t.Fatalf("%s mounted without a signing key: %d", p, w.Code)
		}
	}
	if len(*calls) != 0 {
		t.Fatalf("hub was called %d times", len(*calls))
	}
}

func TestSignedWriteReachesHub(t *testing.T) {
	cases := []struct {
		path, body, hubPath, action, resource, field string
	}{
		{"/api/hub/invites", `{"label":"tim sales"}`, "/v1/invites", "peer.invite", contentResource("tim sales"), "label"},
		{"/api/hub/peers/peer_abc/revoke", `{"reason":"bocor"}`, "/v1/peers/peer_abc/revoke", "peer.revoke", "peer_abc", "reason"},
		{"/api/hub/peers/peer_abc/description", `{"description":""}`, "/v1/peers/peer_abc/description", "peer.describe", contentResource("peer_abc", ""), "description"},
		{"/api/hub/peers/peer_abc/display-name", `{"displayName":"Kantor"}`, "/v1/peers/peer_abc/display-name", "peer.rename", contentResource("peer_abc", "Kantor"), "displayName"},
		{"/api/hub/peers/peer_abc/tags", `{"tags":"a,b"}`, "/v1/peers/peer_abc/tags", "peer.tag", contentResource("peer_abc", "a", "b"), "tags"},
		{"/api/hub/peers/peer_abc/bindings", `{"agentId":"mira"}`, "/v1/peers/peer_abc/bindings", "binding.set", "peer_abc", "agentId"},
		{"/api/hub/peers/peer_abc/bindings/remove", `{"agentId":"mira"}`, "/v1/peers/peer_abc/bindings/remove", "binding.remove", "peer_abc", "agentId"},
		{"/api/hub/pairings/pair_9/reject", `{"reason":"salah"}`, "/v1/pairings/pair_9/reject", "pairing.reject", "pair_9", "reason"},
		{"/api/hub/health/hlt_0123456789abcdef01234567/ack", `{"reason":"seen"}`, "/v1/health/hlt_0123456789abcdef01234567/ack", "health.ack", "hlt_0123456789abcdef01234567", "reason"},
		{"/api/hub/links/lnk_0123456789abcdef01234567/remove", `{"reason":"done"}`, "/v1/links/lnk_0123456789abcdef01234567/remove", "link.remove", "lnk_0123456789abcdef01234567", "reason"},
	}
	for _, tc := range cases {
		t.Run(tc.action, func(t *testing.T) {
			hub, calls := writeHub(t, 200, `{"status":"ok"}`)
			s, pub := writeServer(t, hub.URL)
			ck, csrf := login(t, s)
			w := post(s, tc.path, tc.body, csrf, ck, true)
			if w.Code != 200 {
				t.Fatalf("code %d %s", w.Code, w.Body)
			}
			if len(*calls) != 1 {
				t.Fatalf("hub calls = %d", len(*calls))
			}
			c := (*calls)[0]
			if c.method != "POST" || c.path != tc.hubPath || c.auth != "Bearer "+testToken || c.ctype != "application/json" {
				t.Fatalf("bad upstream request: %+v", c)
			}
			if _, ok := c.body[tc.field]; !ok || len(c.body) != 2 {
				t.Fatalf("body keys: %v", c.body)
			}
			var p guardProof
			if err := json.Unmarshal(c.body["liveGuard"], &p); err != nil {
				t.Fatal(err)
			}
			nonce, _ := base64.RawURLEncoding.DecodeString(p.Nonce)
			sig, _ := base64.RawURLEncoding.DecodeString(p.Signature)
			if len(nonce) < 16 || !ed25519.Verify(pub, guardMessage(tc.action, tc.resource, nonce, p.IssuedAt), sig) {
				t.Fatal("proof does not verify for the bound action/resource")
			}
			if ed25519.Verify(pub, guardMessage("peer.revoke", "other", nonce, p.IssuedAt), sig) {
				t.Fatal("proof verifies for a different binding")
			}
			if d := time.Since(time.Unix(p.IssuedAt, 0)); d > time.Minute || d < -time.Minute {
				t.Fatalf("issuedAt skew %v", d)
			}
		})
	}
}

func TestEachProofIsUnique(t *testing.T) {
	hub, calls := writeHub(t, 200, "{}")
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	for i := 0; i < 2; i++ {
		post(s, "/api/hub/peers/p1/revoke", `{"reason":"r"}`, csrf, ck, true)
	}
	var a, b guardProof
	_ = json.Unmarshal((*calls)[0].body["liveGuard"], &a)
	_ = json.Unmarshal((*calls)[1].body["liveGuard"], &b)
	if a.Nonce == b.Nonce || a.Signature == b.Signature {
		t.Fatal("nonce reused across writes")
	}
}

func TestWriteRejections(t *testing.T) {
	hub, calls := writeHub(t, 200, "{}")
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	long := strings.Repeat("a", 600)
	cases := []struct {
		name, path, body, csrf string
		origin                 bool
		want                   int
	}{
		{"no csrf", "/api/hub/peers/p1/revoke", `{"reason":"r"}`, "", true, 403},
		{"wrong csrf", "/api/hub/peers/p1/revoke", `{"reason":"r"}`, "nope", true, 403},
		{"no origin", "/api/hub/peers/p1/revoke", `{"reason":"r"}`, csrf, false, 403},
		{"bad id", "/api/hub/peers/a.b/revoke", `{"reason":"r"}`, csrf, true, 400},
		{"unknown field", "/api/hub/peers/p1/revoke", `{"reason":"r","liveGuard":{}}`, csrf, true, 400},
		{"smuggled field", "/api/hub/invites", `{"label":"x","scope":"all"}`, csrf, true, 400},
		{"wrong type", "/api/hub/peers/p1/revoke", `{"reason":5}`, csrf, true, 400},
		{"trailing json", "/api/hub/peers/p1/revoke", `{"reason":"r"}{}`, csrf, true, 400},
		{"too long", "/api/hub/peers/p1/revoke", `{"reason":"` + long + `"}`, csrf, true, 400},
		{"bad agent id", "/api/hub/peers/p1/bindings", `{"agentId":"Bad Agent"}`, csrf, true, 400},
		{"control char", "/api/hub/peers/p1/revoke", `{"reason":"a\u0000b"}`, csrf, true, 400},
		{"reason at hub limit ok", "/api/hub/peers/p1/revoke", `{"reason":"` + strings.Repeat("a", 64) + `"}`, csrf, true, 200},
		{"reason over hub limit", "/api/hub/peers/p1/revoke", `{"reason":"` + strings.Repeat("a", 65) + `"}`, csrf, true, 400},
		{"description at hub limit ok", "/api/hub/peers/p1/description", `{"description":"` + strings.Repeat("a", 512) + `"}`, csrf, true, 200},
		{"description over hub limit", "/api/hub/peers/p1/description", `{"description":"` + strings.Repeat("a", 513) + `"}`, csrf, true, 400},
		{"newline refused", "/api/hub/peers/p1/description", `{"description":"a
b"}`, csrf, true, 400},
		{"bidi control refused", "/api/hub/invites", `{"label":"a‮b"}`, csrf, true, 400},
		{"missing field", "/api/hub/peers/p1/description", `{}`, csrf, true, 400},
		{"null body", "/api/hub/peers/p1/description", `null`, csrf, true, 400},
		{"empty reason", "/api/hub/peers/p1/revoke", `{"reason":""}`, csrf, true, 400},
		{"blank label", "/api/hub/invites", `{"label":" "}`, csrf, true, 400},
		{"body too big", "/api/hub/invites", `{"label":"` + strings.Repeat("a", 5000) + `"}`, csrf, true, 400},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if w := post(s, tc.path, tc.body, tc.csrf, ck, tc.origin); w.Code != tc.want {
				t.Fatalf("got %d want %d (%s)", w.Code, tc.want, w.Body)
			}
		})
	}
	if w := do(s, "POST", "/api/hub/peers/p1/revoke", `{"reason":"r"}`, map[string]string{"Origin": "http://127.0.0.1:8088"}); w.Code != 401 {
		t.Fatalf("no session = %d", w.Code)
	}
	if len(*calls) != 2 { // only the two at-limit requests may pass
		t.Fatalf("hub calls = %d, want 2", len(*calls))
	}
}

func TestHubRejectedProofIs502(t *testing.T) {
	hub, _ := writeHub(t, 403, `{"error":"forbidden"}`)
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	if w := post(s, "/api/hub/peers/p1/revoke", `{"reason":"r"}`, csrf, ck, true); w.Code != 502 {
		t.Fatalf("got %d %s", w.Code, w.Body)
	}
}

func TestInviteResponseRelayed(t *testing.T) {
	hub, _ := writeHub(t, 201, `{"inviteId":"inv_1","token":"raw-once"}`)
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	w := post(s, "/api/hub/invites", `{"label":"x"}`, csrf, ck, true)
	if w.Code != 201 || !strings.Contains(w.Body.String(), "raw-once") {
		t.Fatalf("got %d %s", w.Code, w.Body)
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("one-time token response must be no-store")
	}
}

func TestKeyFiles(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "k")
	pub, err := genKey(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := genKey(path); err == nil {
		t.Fatal("genKey must never overwrite an existing key")
	}
	sg, err := loadSigner(path)
	if err != nil || sg.publicKey() != pub {
		t.Fatalf("round trip: %v", err)
	}
	for name, content := range map[string]string{"empty": "", "short": "AAAA", "junk": "!!!"} {
		p := filepath.Join(dir, name)
		_ = os.WriteFile(p, []byte(content), 0o600)
		if _, err := loadSigner(p); err == nil {
			t.Fatalf("%s key file accepted", name)
		}
	}
	if _, err := loadSigner(filepath.Join(dir, "missing")); err == nil {
		t.Fatal("missing key accepted")
	}
}

func TestWriteRateLimit(t *testing.T) {
	hub, calls := writeHub(t, 200, "{}")
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	codes := map[int]int{}
	for i := 0; i < 65; i++ {
		codes[post(s, "/api/hub/peers/p1/revoke", `{"reason":"r"}`, csrf, ck, true).Code]++
	}
	if codes[200] != 60 || codes[429] != 5 || len(*calls) != 60 {
		t.Fatalf("codes=%v hub calls=%d", codes, len(*calls))
	}
}

func TestOriginSchemeMustMatch(t *testing.T) {
	hub, calls := writeHub(t, 200, "{}")
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	h := map[string]string{"Content-Type": "application/json", "X-CSRF-Token": csrf, "Origin": "https://127.0.0.1:8088"}
	if w := do(s, "POST", "/api/hub/invites", `{"label":"x"}`, h, ck); w.Code != 403 || len(*calls) != 0 {
		t.Fatalf("https origin on a plain-http server = %d", w.Code)
	}
}

func TestParseTags(t *testing.T) {
	got, ok := parseTags(" Finance, region:id ,finance,, ")
	if !ok || len(got) != 2 || got[0] != "finance" || got[1] != "region:id" {
		t.Fatalf("parseTags = %v %v", got, ok)
	}
	if got, ok := parseTags(""); !ok || got == nil || len(got) != 0 {
		t.Fatalf("empty must clear with an empty (non-nil) list: %v %v", got, ok)
	}
	for _, bad := range []string{"a b", "-x", "ok,bad tag", strings.Repeat("a", 33), "a,b,c,d,e,f,g,h,i,j,k", "x;y"} {
		if _, ok := parseTags(bad); ok {
			t.Fatalf("%q must be rejected", bad)
		}
	}
}

func TestTagsAreSentAsArray(t *testing.T) {
	hub, calls := writeHub(t, 200, "{}")
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	if w := post(s, "/api/hub/peers/p1/tags", `{"tags":"Finance, id"}`, csrf, ck, true); w.Code != 200 {
		t.Fatalf("code %d", w.Code)
	}
	var tags []string
	if err := json.Unmarshal((*calls)[0].body["tags"], &tags); err != nil || len(tags) != 2 || tags[0] != "finance" {
		t.Fatalf("hub got tags %s (%v)", (*calls)[0].body["tags"], err)
	}
	if w := post(s, "/api/hub/peers/p1/tags", `{"tags":"bad tag"}`, csrf, ck, true); w.Code != 400 || len(*calls) != 1 {
		t.Fatalf("bad tag = %d, hub calls %d", w.Code, len(*calls))
	}
	if w := post(s, "/api/hub/peers/p1/display-name", `{"displayName":"x\ny"}`, csrf, ck, true); w.Code != 400 {
		t.Fatalf("newline in name = %d", w.Code)
	}
}

func TestAutostartIsSentAsBool(t *testing.T) {
	hub, calls := writeHub(t, 200, "{}")
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	for val, want := range map[string]string{"on": "true", "off": "false"} {
		before := len(*calls)
		if w := post(s, "/api/hub/peers/p1/autostart", `{"autostart":"`+val+`"}`, csrf, ck, true); w.Code != 200 {
			t.Fatalf("%s: code %d", val, w.Code)
		}
		if got := string((*calls)[before].body["autostart"]); got != want {
			t.Fatalf("%s sent as %s, want %s", val, got, want)
		}
	}
	n := len(*calls)
	for _, bad := range []string{`{"autostart":""}`, `{"autostart":"maybe"}`, `{"autostart":"true"}`, `{}`} {
		if w := post(s, "/api/hub/peers/p1/autostart", bad, csrf, ck, true); w.Code != 400 || len(*calls) != n {
			t.Fatalf("%s = %d, hub calls %d", bad, w.Code, len(*calls))
		}
	}
}

func TestLinkSetIsSignedPerPairAndValidated(t *testing.T) {
	hub, calls := writeHub(t, 200, `{"id":"lnk_x"}`)
	s, pub := writeServer(t, hub.URL)
	ck, csrf := login(t, s)

	// Both orders of the same pair bind to the same canonical resource.
	for _, body := range []string{
		`{"peerA":"peer_b","peerB":"peer_a","direction":"a_to_b"}`,
		`{"peerA":"peer_a","peerB":"peer_b","direction":"both"}`,
	} {
		if w := post(s, "/api/hub/links", body, csrf, ck, true); w.Code != 200 {
			t.Fatalf("%s: %d %s", body, w.Code, w.Body)
		}
	}
	if len(*calls) != 2 {
		t.Fatalf("hub calls = %d", len(*calls))
	}
	for _, c := range *calls {
		if c.path != "/v1/links" || c.auth != "Bearer "+testToken {
			t.Fatalf("bad upstream request: %+v", c)
		}
		var p guardProof
		if err := json.Unmarshal(c.body["liveGuard"], &p); err != nil {
			t.Fatal(err)
		}
		nonce, _ := base64.RawURLEncoding.DecodeString(p.Nonce)
		sig, _ := base64.RawURLEncoding.DecodeString(p.Signature)
		if !ed25519.Verify(pub, guardMessage("link.set", "peer_a:peer_b", nonce, p.IssuedAt), sig) {
			t.Fatal("proof must bind to link.set and the canonical pair")
		}
		if ed25519.Verify(pub, guardMessage("link.set", "peer_a:peer_c", nonce, p.IssuedAt), sig) {
			t.Fatal("proof verifies for a different pair")
		}
	}

	before := len(*calls)
	for name, body := range map[string]string{
		"same peer":     `{"peerA":"peer_a","peerB":"peer_a","direction":"both"}`,
		"bad direction": `{"peerA":"peer_a","peerB":"peer_b","direction":"sideways"}`,
		"bad id":        `{"peerA":"peer a","peerB":"peer_b","direction":"both"}`,
		"unknown field": `{"peerA":"peer_a","peerB":"peer_b","direction":"both","x":1}`,
	} {
		if w := post(s, "/api/hub/links", body, csrf, ck, true); w.Code != 400 {
			t.Errorf("%s: want 400, got %d", name, w.Code)
		}
	}
	if w := post(s, "/api/hub/links", `{"peerA":"peer_a","peerB":"peer_b","direction":"both"}`, csrf, ck, false); w.Code != 403 {
		t.Errorf("without Origin: %d", w.Code)
	}
	if len(*calls) != before {
		t.Fatalf("a refused request reached the hub (%d calls)", len(*calls)-before)
	}
}

func TestLinkPolicyAndGovernanceAreSigned(t *testing.T) {
	hub, calls := writeHub(t, 200, `{"ok":true}`)
	s, pub := writeServer(t, hub.URL)
	ck, csrf := login(t, s)

	verify := func(c hubCall, action, resource string) {
		t.Helper()
		var p guardProof
		if err := json.Unmarshal(c.body["liveGuard"], &p); err != nil {
			t.Fatal(err)
		}
		nonce, _ := base64.RawURLEncoding.DecodeString(p.Nonce)
		sig, _ := base64.RawURLEncoding.DecodeString(p.Signature)
		if !ed25519.Verify(pub, guardMessage(action, resource, nonce, p.IssuedAt), sig) {
			t.Fatalf("proof must bind to %s on %s", action, resource)
		}
		if ed25519.Verify(pub, guardMessage(action, resource+"x", nonce, p.IssuedAt), sig) {
			t.Fatalf("proof for %s verifies for another resource", action)
		}
	}

	body := `{"policy":{"maxQuestionBytes":2000,"maxMessagesPerHour":10,"maxAttachmentBytes":0,"allowedMimeTypes":["text/*"],"activeHours":{"start":"08:00","end":"18:00","timezone":"Asia/Jakarta","days":[1,2,3]},"agentRules":[{"peer":"peer_1","from":"main","to":"reader"}]}}`
	if w := post(s, "/api/hub/links/lnk_abc/policy", body, csrf, ck, true); w.Code != 200 {
		t.Fatalf("policy: %d %s", w.Code, w.Body)
	}
	gov := `{"approvedSkills":["weather"],"approvedModels":[],"auditRetentionDays":90,"messageRetentionDays":0,"maskExports":true}`
	if w := post(s, "/api/hub/governance", gov, csrf, ck, true); w.Code != 200 {
		t.Fatalf("governance: %d %s", w.Code, w.Body)
	}
	if len(*calls) != 2 {
		t.Fatalf("hub calls = %d", len(*calls))
	}
	if (*calls)[0].path != "/v1/links/lnk_abc/policy" || (*calls)[1].path != "/v1/governance" {
		t.Fatalf("paths: %s %s", (*calls)[0].path, (*calls)[1].path)
	}
	verify((*calls)[0], "link.policy", linkPolicyResource("lnk_abc", linkPolicyBody{
		MaxQuestionBytes: 2000, MaxMessagesPerHour: 10, AllowedMimeTypes: []string{"text/*"},
		ActiveHours: &activeHoursBody{Start: "08:00", End: "18:00", Timezone: "Asia/Jakarta", Days: []int{1, 2, 3}},
		AgentRules:  []agentRuleBody{{Peer: "peer_1", From: "main", To: "reader"}},
	}))
	if !strings.Contains(string((*calls)[0].body["policy"]), `"agentRules":[{"peer":"peer_1","from":"main","to":"reader"}]`) {
		t.Fatalf("the agent pairs must reach the hub: %s", (*calls)[0].body["policy"])
	}
	verify((*calls)[1], "governance.set", governanceResource(governanceRequest{
		ApprovedSkills: []string{"weather"}, ApprovedModels: []string{}, AuditRetentionDays: 90, MaskExports: true,
	}))

	before := len(*calls)
	for name, c := range map[string][2]string{
		"unknown field policy": {"/api/hub/links/lnk_abc/policy", `{"policy":{"x":1}}`},
		"bad link id":          {"/api/hub/links/lnk%20abc/policy", `{"policy":{}}`},
		"unknown rule field":   {"/api/hub/links/lnk_abc/policy", `{"policy":{"agentRules":[{"peer":"a","from":"b","to":"c","x":1}]}}`},
		"unknown field gov":    {"/api/hub/governance", `{"approvedSkills":[],"extra":true}`},
		"newline in name":      {"/api/hub/governance", `{"approvedSkills":["a\nb"]}`},
	} {
		if w := post(s, c[0], c[1], csrf, ck, true); w.Code != 400 {
			t.Errorf("%s: want 400, got %d", name, w.Code)
		}
	}
	if w := post(s, "/api/hub/governance", gov, csrf, ck, false); w.Code != 403 {
		t.Errorf("without Origin: %d", w.Code)
	}
	if len(*calls) != before {
		t.Fatalf("a refused request reached the hub (%d calls)", len(*calls)-before)
	}
}
