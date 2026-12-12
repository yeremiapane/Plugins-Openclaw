package main

import (
	"strings"
	"testing"
)

// The same vector is asserted by the Hub (api.TestSkillGuardResourceVector);
// if either side changes, every skill write is refused.
func TestSkillGuardResourceVector(t *testing.T) {
	got := skillGuardResource("peer_1", "claude-code", "put", "notes", "hello")
	if got != "81182525449adc262bc53c97491f3c687cd89fade952117f66b0817a1543c52d" {
		t.Fatalf("resource = %s", got)
	}
}

func TestExtActRejectsCleartext(t *testing.T) {
	if got := extActSafe(`{"action":"install","kind":"mcp","name":"apify","url":"https://mcp.apify.com/"}`); got != "" {
		t.Fatalf("https mcp: %s", got)
	}
	for _, body := range []string{
		`{"action":"install","kind":"mcp","name":"apify","url":"http://mcp.apify.com/"}`,
		`{"action":"install","kind":"mcp","name":"apify","url":"https://user:token@mcp.apify.com/mcp"}`,
		`{"action":"install","kind":"mcp","name":"apify","url":"https://mcp.apify.com/mcp?api_key=sk-live"}`,
		`{"action":"add","kind":"channel","name":"telegram","secret":"12345678"}`,
		`{"action":"install","kind":"mcp","name":"apify","apiKey":"sk-live-secret"}`,
	} {
		if got := extActSafe(body); got == "" {
			t.Fatalf("accepted cleartext: %s", body)
		}
	}
}

func TestLoginCodeAcceptsLoopbackCallback(t *testing.T) {
	ok := `{"loginId":"0123abcd","code":"http://127.0.0.1:54545/callback?code=abc123XY&state=statevalue"}`
	if !validLoginRequest(ok) {
		t.Fatal("loopback callback refused")
	}
	if validLoginRequest(`{"loginId":"0123abcd","code":"https://evil.example/callback?code=abc123XY"}`) {
		t.Fatal("remote callback accepted")
	}
	if !validLoginRequest(`{"loginId":"0123abcd","code":"ABCD-EFGH"}`) {
		t.Fatal("device code refused")
	}
}

func TestValidConfigPatch(t *testing.T) {
	for p, want := range map[string]bool{
		`{"model":"a"}`: true, `{"n":5,"b":true}`: true, `{}`: false, `x`: false, `{"a":{"b":1}}`: false, `{"a":["x"]}`: false, "{\"a\":\"x\\ny\"}": false, `{"":"x"}`: false,
		`{"sealed":"` + strings.Repeat("A", 600) + `"}`:  true,
		`{"code":"` + strings.Repeat("a", 1500) + `"}`:   true,
		`{"note":"` + strings.Repeat("A", 513) + `"}`:    false,
		`{"sealed":"` + strings.Repeat("A", 1025) + `"}`: false,
	} {
		if got := validConfigPatch(p); got != want {
			t.Errorf("%s: got %v want %v", p, got, want)
		}
	}
}
