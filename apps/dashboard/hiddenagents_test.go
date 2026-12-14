package main

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func hideBody(peer, agent string, hidden bool) string {
	b, _ := json.Marshal(map[string]any{"peerId": peer, "agentId": agent, "hidden": hidden})
	return string(b)
}

func TestHiddenAgentRefusesSkillAndBindingWrites(t *testing.T) {
	hub, calls := writeHub(t, 200, `{"id":"cmd_1"}`)
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)

	if w := post(s, "/api/settings/agents", hideBody("peer_1", "claude-code", true), csrf, ck, true); w.Code != 200 {
		t.Fatalf("hide: %d %s", w.Code, w.Body)
	}
	if w := post(s, "/api/settings/agents", hideBody("", "support", true), csrf, ck, true); w.Code != 200 {
		t.Fatalf("hide owner agent: %d %s", w.Code, w.Body)
	}
	before := len(*calls)

	w := post(s, "/api/hub/skills", `{"op":"get","skill":"notes","agentId":"claude-code","peerId":"peer_1"}`, csrf, ck, true)
	if w.Code != 403 || !strings.Contains(w.Body.String(), "hidden") {
		t.Fatalf("skill on hidden agent: %d %s", w.Code, w.Body)
	}
	w = post(s, "/api/hub/peers/peer_1/bindings", `{"agentId":"support"}`, csrf, ck, true)
	if w.Code != 403 {
		t.Fatalf("binding for hidden owner agent: %d %s", w.Code, w.Body)
	}
	w = post(s, "/api/hub/peers/peer_1/bindings/remove", `{"agentId":"support"}`, csrf, ck, true)
	if w.Code != 403 {
		t.Fatalf("binding removal for hidden owner agent: %d %s", w.Code, w.Body)
	}
	if len(*calls) != before {
		t.Fatal("the hub was called for a hidden agent")
	}
	// The same id on another machine is a different agent and stays configurable.
	if w = post(s, "/api/hub/skills", `{"op":"get","skill":"notes","agentId":"claude-code","peerId":"peer_2"}`, csrf, ck, true); w.Code == 403 {
		t.Fatalf("an agent with the same id on another peer was refused: %s", w.Body)
	}
}

func TestShownAgainBecomesConfigurable(t *testing.T) {
	hub, _ := writeHub(t, 200, `{"id":"cmd_1"}`)
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	post(s, "/api/settings/agents", hideBody("peer_1", "codex", true), csrf, ck, true)
	if w := post(s, "/api/hub/skills", `{"op":"get","skill":"notes","agentId":"codex","peerId":"peer_1"}`, csrf, ck, true); w.Code != 403 {
		t.Fatalf("hidden: %d", w.Code)
	}
	if w := post(s, "/api/settings/agents", hideBody("peer_1", "codex", false), csrf, ck, true); w.Code != 200 {
		t.Fatalf("show: %d %s", w.Code, w.Body)
	}
	if w := post(s, "/api/hub/skills", `{"op":"get","skill":"notes","agentId":"codex","peerId":"peer_1"}`, csrf, ck, true); w.Code == 403 {
		t.Fatalf("still refused after showing again: %s", w.Body)
	}
	w := do(s, "GET", "/api/settings/agents", "", nil, ck)
	var v struct{ Hidden []hiddenEntry }
	_ = json.Unmarshal(w.Body.Bytes(), &v)
	if w.Code != 200 || len(v.Hidden) != 0 {
		t.Fatalf("list after showing: %d %s", w.Code, w.Body)
	}
}

func TestHideRequiresAdminAndValidInput(t *testing.T) {
	hub, _ := writeHub(t, 200, `{}`)
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	for _, body := range []string{hideBody("peer_1", "", true), hideBody("bad id", "x", true), hideBody("", "a\nb", true), `{"agentId":"x","extra":1}`} {
		if w := post(s, "/api/settings/agents", body, csrf, ck, true); w.Code != 400 {
			t.Fatalf("%s: got %d", body, w.Code)
		}
	}
	if w := post(s, "/api/settings/agents", hideBody("", "x", true), csrf, ck, false); w.Code != 403 {
		t.Fatalf("cross-origin: %d", w.Code)
	}
	s.users.mu.Lock()
	s.users.users["admin"].Role = roleOperator
	s.users.mu.Unlock()
	if w := post(s, "/api/settings/agents", hideBody("", "x", true), csrf, ck, true); w.Code != 403 {
		t.Fatalf("operator hid an agent: %d", w.Code)
	}
}

func TestHiddenAgentsSurviveRestart(t *testing.T) {
	hub, _ := writeHub(t, 200, `{}`)
	s, _ := userServer(t, hub.URL, true)
	a, _ := loginAs(t, s, "admin", adminPW)
	if w := post(s, "/api/settings/agents", hideBody("peer_1", "codex", true), a.csrf, a.ck, true); w.Code != 200 {
		t.Fatalf("hide: %d %s", w.Code, w.Body)
	}
	if w := post(s, "/api/settings/agents", hideBody("", "support", true), a.csrf, a.ck, true); w.Code != 200 {
		t.Fatalf("hide: %d %s", w.Code, w.Body)
	}
	// A new server on the same data directory is a restart.
	s2 := &server{cfg: s.cfg, sess: s.sess}
	s2.loadDashSettings()
	if !s2.agentHidden("peer_1", "codex") || !s2.agentHidden("", "support") || s2.agentHidden("peer_2", "codex") {
		t.Fatalf("restored set wrong: %v", s2.hidden.list())
	}
	// The idle limit saved in the same file is not lost by hiding an agent.
	raw, err := os.ReadFile(settingsFilePath(s.cfg.UsersFile))
	if err != nil || !strings.Contains(string(raw), "idleMinutes") {
		t.Fatalf("settings file: %v %s", err, raw)
	}
}

func TestInvalidHiddenKeysAreDropped(t *testing.T) {
	var h hiddenAgents
	h.replace([]string{"peer_1|codex", "|support", "no-separator", "bad id|x", "peer_1|"})
	if got := h.list(); len(got) != 2 {
		t.Fatalf("kept %v", got)
	}
}
