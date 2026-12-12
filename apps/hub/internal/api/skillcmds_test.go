package api

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
)

type skillBody struct {
	PeerID    string          `json:"peerId,omitempty"`
	AgentID   string          `json:"agentId"`
	Op        string          `json:"op"`
	Skill     string          `json:"skill"`
	Content   string          `json:"content,omitempty"`
	LiveGuard auth.GuardProof `json:"liveGuard"`
}

const goodSkill = "---\nname: notes\ndescription: take notes\n---\nBody."

func TestSkillCommandLifecycle(t *testing.T) {
	h := newAPIHarness(t)
	ctx := context.Background()
	if _, err := h.bindings.CreatePeer(ctx, domain.Peer{ID: "peer_1", OwnerID: testOwnerID, Status: domain.PeerActive}); err != nil {
		t.Fatal(err)
	}
	if err := h.bindings.ReplaceOwnerAgents(ctx, testOwnerID, "claude", []domain.AgentInfo{{ID: "claude-code", Name: "Claude Code", Runtime: "claude"}}); err != nil {
		t.Fatal(err)
	}
	post := func(b skillBody, resource string) int {
		b.LiveGuard = h.liveGuardProof("skill.manage", resource)
		return h.do(http.MethodPost, "/v1/skill-commands", testOwnerToken, b).Code
	}
	put := skillBody{AgentID: "claude-code", Op: "put", Skill: "notes", Content: goodSkill}
	res := SkillGuardResource("", "claude-code", "put", "notes", goodSkill)

	// A proof for other content (or no proof) is refused.
	if c := post(put, SkillGuardResource("", "claude-code", "put", "notes", goodSkill+"x")); c != http.StatusForbidden {
		t.Fatalf("proof for other content: %d", c)
	}
	// Bad names and content never reach the guard.
	for _, bad := range []skillBody{
		{AgentID: "claude-code", Op: "put", Skill: "../etc", Content: goodSkill},
		{AgentID: "claude-code", Op: "put", Skill: "notes", Content: "no front matter"},
		{AgentID: "claude-code", Op: "put", Skill: "other", Content: goodSkill}, // name mismatch
		{AgentID: "claude-code", Op: "delete", Skill: "notes", Content: "x"},
		{AgentID: "claude-code", Op: "rm", Skill: "notes"},
	} {
		if c := post(bad, res); c != http.StatusBadRequest {
			t.Fatalf("bad %+v: %d", bad, c)
		}
	}
	// Unknown agent: 404.
	if c := post(skillBody{AgentID: "ghost", Op: "delete", Skill: "notes"}, SkillGuardResource("", "ghost", "delete", "notes", "")); c != http.StatusNotFound {
		t.Fatalf("unknown agent: %d", c)
	}
	if c := post(put, res); c != http.StatusOK {
		t.Fatalf("queue: %d", c)
	}
	if len(h.waker.peers) != 0 {
		t.Fatalf("an owner-side command must not wake a peer: %v", h.waker.peers)
	}

	// The wrong runtime sees nothing; the right one claims it exactly once.
	claim := func(rt string) []domain.SkillCommand {
		w := h.claimOwnerSkills(rt)
		var out struct {
			Commands []domain.SkillCommand `json:"commands"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return out.Commands
	}
	if len(claim("codex")) != 0 {
		t.Fatal("codex executor must not see a claude command")
	}
	got := claim("claude")
	if len(got) != 1 || got[0].Content != goodSkill || got[0].Skill != "notes" {
		t.Fatalf("claim: %+v", got)
	}
	if len(claim("claude")) != 0 {
		t.Fatal("a command is delivered once")
	}
	if c := h.finishOwnerSkill(got[0].ID, map[string]any{"ok": true, "message": "written"}).Code; c != http.StatusOK {
		t.Fatalf("result: %d", c)
	}
	if c := h.finishOwnerSkill(got[0].ID, map[string]any{"ok": true}).Code; c != http.StatusNotFound {
		t.Fatalf("second result: %d", c)
	}
	w := h.do(http.MethodGet, "/v1/skill-commands", testOwnerToken, nil)
	var list struct {
		Commands []domain.SkillCommand `json:"commands"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &list)
	if len(list.Commands) != 1 || list.Commands[0].Status != "done" || list.Commands[0].Content != "" {
		t.Fatalf("list: %+v", list.Commands)
	}
}

func TestSkillGuardResourceVector(t *testing.T) {
	if got := SkillGuardResource("peer_1", "claude-code", "put", "notes", "hello"); got != "81182525449adc262bc53c97491f3c687cd89fade952117f66b0817a1543c52d" {
		t.Fatalf("resource = %s", got)
	}
}

func TestOwnerSkillExecGuardRequired(t *testing.T) {
	h := newAPIHarness(t)
	if c := h.do(http.MethodGet, "/v1/skill-commands/pending?runtime=claude", testOwnerToken, nil).Code; c != http.StatusForbidden {
		t.Fatalf("claim without guard: %d", c)
	}
	if c := h.do(http.MethodPost, "/v1/skill-commands/cmd_x/result", testOwnerToken, map[string]any{"ok": true, "message": "x"}).Code; c != http.StatusForbidden {
		t.Fatalf("finish without guard: %d", c)
	}
	if c := h.claimOwnerSkills("claude").Code; c != http.StatusOK {
		t.Fatalf("claim with guard: %d", c)
	}
}

func TestSkillGetReturnsBodyOnce(t *testing.T) {
	h := newAPIHarness(t)
	ctx := context.Background()
	if err := h.bindings.ReplaceOwnerAgents(ctx, testOwnerID, "claude", []domain.AgentInfo{{ID: "claude-code", Name: "Claude Code", Runtime: "claude"}}); err != nil {
		t.Fatal(err)
	}
	b := skillBody{AgentID: "claude-code", Op: "get", Skill: "notes"}
	b.LiveGuard = h.liveGuardProof("skill.manage", SkillGuardResource("", "claude-code", "get", "notes", ""))
	if c := h.do(http.MethodPost, "/v1/skill-commands", testOwnerToken, b).Code; c != http.StatusOK {
		t.Fatalf("queue get: %d", c)
	}
	// A get carries no content.
	b.Content = "x"
	b.LiveGuard = h.liveGuardProof("skill.manage", SkillGuardResource("", "claude-code", "get", "notes", "x"))
	if c := h.do(http.MethodPost, "/v1/skill-commands", testOwnerToken, b).Code; c != http.StatusBadRequest {
		t.Fatalf("get with content: %d", c)
	}
	w := h.claimOwnerSkills("claude")
	var out struct {
		Commands []domain.SkillCommand `json:"commands"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	if len(out.Commands) != 1 || out.Commands[0].Op != "get" {
		t.Fatalf("claim: %+v", out.Commands)
	}
	if c := h.finishOwnerSkill(out.Commands[0].ID, map[string]any{"ok": true, "message": "read", "content": goodSkill}).Code; c != http.StatusOK {
		t.Fatalf("result: %d", c)
	}
	w = h.do(http.MethodGet, "/v1/skill-commands", testOwnerToken, nil)
	out.Commands = nil
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	if len(out.Commands) != 1 || out.Commands[0].Content != goodSkill || out.Commands[0].Status != "done" {
		t.Fatalf("list: %+v", out.Commands)
	}
}

func TestSkillCommandWakesTheTargetPeer(t *testing.T) {
	h := newAPIHarness(t)
	ctx := context.Background()
	if _, err := h.bindings.CreatePeer(ctx, domain.Peer{ID: "peer_1", OwnerID: testOwnerID, Status: domain.PeerActive}); err != nil {
		t.Fatal(err)
	}
	if err := h.bindings.ReplaceOwnerAgents(ctx, testOwnerID, "claude", nil); err != nil {
		t.Fatal(err)
	}
	if err := h.bindings.ReplacePeerAgents(ctx, "peer_1", []domain.AgentInfo{{ID: "hermes-x", Name: "Hermes", Runtime: "hermes"}}); err != nil {
		t.Fatal(err)
	}
	b := skillBody{PeerID: "peer_1", AgentID: "hermes-x", Op: "get", Skill: "notes"}
	b.LiveGuard = h.liveGuardProof("skill.manage", SkillGuardResource("peer_1", "hermes-x", "get", "notes", ""))
	if c := h.do(http.MethodPost, "/v1/skill-commands", testOwnerToken, b).Code; c != http.StatusOK {
		t.Fatalf("queue: %d", c)
	}
	if len(h.waker.peers) != 1 || h.waker.peers[0] != "peer_1" {
		t.Fatalf("wake: %v", h.waker.peers)
	}
}

func TestOwnerClaimNeverSetsPollInterval(t *testing.T) {
	h := newAPIHarness(t)
	w := h.claimOwnerSkills("claude")
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if _, has := out["pollSeconds"]; has {
		t.Fatalf("owner executors cannot be woken, so they must not be told to poll slowly: %v", out)
	}
	if _, has := out["maxReadBytes"]; !has {
		t.Fatalf("read limit missing: %v", out)
	}
}

func TestSkillCommandStreamsStatusAndWakesExecutors(t *testing.T) {
	h := newAPIHarness(t)
	ctx := context.Background()
	if err := h.bindings.ReplaceOwnerAgents(ctx, testOwnerID, "claude", []domain.AgentInfo{{ID: "claude-code", Name: "Claude Code", Runtime: "claude"}}); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h.mux)
	defer srv.Close()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel() // runs first: closes the open streams so srv.Close can return
	open := func(path string) *bufio.Scanner {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+path, nil)
		req.Header.Set("Authorization", "Bearer "+testOwnerToken)
		resp, err := http.DefaultClient.Do(req)
		if err != nil || resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
			t.Fatalf("stream %s: %v %v", path, err, resp)
		}
		t.Cleanup(func() { resp.Body.Close() })
		return bufio.NewScanner(resp.Body)
	}
	// next returns the next "event:" name and its data line.
	next := func(sc *bufio.Scanner) (string, string) {
		var ev, data string
		done := make(chan struct{})
		go func() {
			defer close(done)
			for sc.Scan() {
				line := sc.Text()
				switch {
				case strings.HasPrefix(line, "event: "):
					ev = strings.TrimPrefix(line, "event: ")
				case strings.HasPrefix(line, "data: "):
					data = strings.TrimPrefix(line, "data: ")
					return
				}
			}
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("no event within 5s")
		}
		return ev, data
	}

	wake := open("/v1/skill-commands/wake")
	res := SkillGuardResource("", "claude-code", "get", "notes", "")
	w := h.do(http.MethodPost, "/v1/skill-commands", testOwnerToken, skillBody{AgentID: "claude-code", Op: "get", Skill: "notes", LiveGuard: h.liveGuardProof("skill.manage", res)})
	var q struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &q); err != nil || q.ID == "" {
		t.Fatalf("queue: %d %s", w.Code, w.Body)
	}
	if ev, _ := next(wake); ev != "wake" {
		t.Fatalf("executor not woken: %q", ev)
	}

	st := open("/v1/skill-commands/" + q.ID + "/events")
	status := func() string {
		_, d := next(st)
		var c struct {
			Status string `json:"status"`
		}
		_ = json.Unmarshal([]byte(d), &c)
		return c.Status
	}
	if s := status(); s != "pending" {
		t.Fatalf("first status %q", s)
	}
	h.claimOwnerSkills("claude")
	if s := status(); s != "claimed" {
		t.Fatalf("after claim %q", s)
	}
	h.finishOwnerSkill(q.ID, map[string]any{"ok": true, "message": "read", "content": goodSkill})
	if s := status(); s != "done" {
		t.Fatalf("after result %q", s)
	}
}

func TestSkillInstallCarriesTheSourceURL(t *testing.T) {
	h := newAPIHarness(t)
	ctx := context.Background()
	if err := h.bindings.ReplaceOwnerAgents(ctx, testOwnerID, "claude", []domain.AgentInfo{{ID: "claude-code", Name: "Claude Code", Runtime: "claude"}}); err != nil {
		t.Fatal(err)
	}
	post := func(src string) int {
		b := skillBody{AgentID: "claude-code", Op: "install", Skill: "pdf", Content: src}
		b.LiveGuard = h.liveGuardProof("skill.manage", SkillGuardResource("", "claude-code", "install", "pdf", src))
		return h.do(http.MethodPost, "/v1/skill-commands", testOwnerToken, b).Code
	}
	for _, bad := range []string{"", "ftp://x/y", "file:///etc/passwd", "https://a b", "javascript:alert(1)", "https://" + strings.Repeat("a", 3000)} {
		if c := post(bad); c != http.StatusBadRequest {
			t.Fatalf("source %.20q: %d", bad, c)
		}
	}
	for _, ok := range []string{"https://github.com/anthropics/skills/tree/main/skills/pdf", "npm:some-skill@1.2.3", "https://github.com/o/r#path=skills/pdf", "http://intranet.local/skill.tgz"} {
		if c := post(ok); c != http.StatusOK {
			t.Fatalf("source %q: %d", ok, c)
		}
	}
}

func TestSkillInspectReturnsItsResultBriefly(t *testing.T) {
	h := newAPIHarness(t)
	ctx := context.Background()
	if err := h.bindings.ReplaceOwnerAgents(ctx, testOwnerID, "claude", []domain.AgentInfo{{ID: "claude-code", Name: "Claude Code", Runtime: "claude"}}); err != nil {
		t.Fatal(err)
	}
	src := "https://github.com/o/r"
	b := skillBody{AgentID: "claude-code", Op: "inspect", Skill: "scan", Content: src}
	b.LiveGuard = h.liveGuardProof("skill.manage", SkillGuardResource("", "claude-code", "inspect", "scan", src))
	rec := h.do(http.MethodPost, "/v1/skill-commands", testOwnerToken, b)
	if rec.Code != http.StatusOK {
		t.Fatalf("queue inspect: %d", rec.Code)
	}
	var made struct{ ID string }
	_ = json.Unmarshal(rec.Body.Bytes(), &made)
	if c := h.claimOwnerSkills("claude").Code; c != http.StatusOK {
		t.Fatalf("claim: %d", c)
	}
	list := `[{"path":"a","name":"a"}]`
	if c := h.finishOwnerSkill(made.ID, map[string]any{"ok": true, "message": "1 skills", "content": list}).Code; c != http.StatusOK {
		t.Fatalf("finish: %d", c)
	}
	body := h.do(http.MethodGet, "/v1/skill-commands", testOwnerToken, nil).Body.String()
	if !strings.Contains(body, `"path":"a"`) && !strings.Contains(body, `\"path\":\"a\"`) {
		t.Fatalf("result not returned: %s", body)
	}
}

func TestAgentConfigCommands(t *testing.T) {
	h := newAPIHarness(t)
	ctx := context.Background()
	if err := h.bindings.ReplaceOwnerAgents(ctx, testOwnerID, "claude", []domain.AgentInfo{{ID: "claude-code", Name: "Claude Code", Runtime: "claude"}}); err != nil {
		t.Fatal(err)
	}
	queue := func(op, skill, content string) int {
		b := skillBody{AgentID: "claude-code", Op: op, Skill: skill, Content: content}
		b.LiveGuard = h.liveGuardProof("skill.manage", SkillGuardResource("", "claude-code", op, skill, content))
		return h.do(http.MethodPost, "/v1/skill-commands", testOwnerToken, b).Code
	}
	patch := `{"model":"sonnet","maxTurns":20,"flag":true}`
	if c := queue("config-put", "config", patch); c != http.StatusOK {
		t.Fatalf("valid patch: %d", c)
	}
	if c := queue("config-get", "config", ""); c != http.StatusOK {
		t.Fatalf("config-get: %d", c)
	}
	for name, tc := range map[string][3]string{
		"wrong name":    {"config-put", "notes", patch},
		"not json":      {"config-put", "config", "model=x"},
		"empty object":  {"config-put", "config", "{}"},
		"nested value":  {"config-put", "config", `{"a":{"b":1}}`},
		"array value":   {"config-put", "config", `{"a":["x"]}`},
		"newline value": {"config-put", "config", `{"a":"x\ny"}`},
		"get w content": {"config-get", "config", patch},
	} {
		if c := queue(tc[0], tc[1], tc[2]); c != http.StatusBadRequest {
			t.Errorf("%s: got %d, want 400", name, c)
		}
	}
	raw := strings.Repeat("a: 1\n", 1000)
	if c := queue("config-raw-put", "config", raw); c != http.StatusOK {
		t.Fatalf("raw put: %d", c)
	}
	if c := queue("config-raw-get", "config", ""); c != http.StatusOK {
		t.Fatalf("raw get: %d", c)
	}
	if c := queue("config-models", "config", ""); c != http.StatusOK {
		t.Fatalf("models: %d", c)
	}
	if c := queue("config-models", "config", `{"provider":"xai"}`); c != http.StatusOK {
		t.Fatalf("models provider: %d", c)
	}
	for name, tc := range map[string][3]string{
		"raw empty":     {"config-raw-put", "config", ""},
		"raw nul":       {"config-raw-put", "config", "a\x00b"},
		"raw too big":   {"config-raw-put", "config", strings.Repeat("x", domain.MaxConfigRaw+1)},
		"raw get body":  {"config-raw-get", "config", "x"},
		"models nested": {"config-models", "config", `{"a":{}}`},
	} {
		if c := queue(tc[0], tc[1], tc[2]); c != http.StatusBadRequest {
			t.Errorf("%s: got %d, want 400", name, c)
		}
	}
	if c := queue("secret-key", "config", ""); c != http.StatusOK {
		t.Fatalf("secret-key: %d", c)
	}
	if c := queue("model-install", "config", `{"provider":"xai","label":"x","sealed":"`+strings.Repeat("A", 32)+`"}`); c != http.StatusOK {
		t.Fatalf("model-install: %d", c)
	}
	if c := queue("model-install", "config", `{"provider":"xai","label":"x","sealed":"`+strings.Repeat("B", 700)+`"}`); c != http.StatusOK {
		t.Fatalf("long sealed model-install: %d", c)
	}
	if c := queue("model-install", "config", `{"provider":"xai","apiKey":"sk-plaintext"}`); c != http.StatusBadRequest {
		t.Errorf("plaintext model key: %d", c)
	}
	if c := queue("model-install", "config", `{"provider":"xai","sealed":"short"}`); c != http.StatusBadRequest {
		t.Errorf("short sealed model key: %d", c)
	}
	if c := queue("model-install", "config", `{"provider":"xai","sealed":"`+strings.Repeat("C", 1025)+`"}`); c != http.StatusBadRequest {
		t.Errorf("oversized sealed model key: %d", c)
	}
	if c := queue("model-install", "config", `{"provider":{"a":1}}`); c != http.StatusBadRequest {
		t.Errorf("model-install nested: %d", c)
	}
	if c := queue("model-login", "config", `{"provider":"xai-oauth"}`); c != http.StatusOK {
		t.Fatalf("model-login: %d", c)
	}
	if c := queue("model-login", "config", `{"a":{"b":1}}`); c != http.StatusBadRequest {
		t.Errorf("model-login nested: %d", c)
	}
	if c := queue("agent-add", "agent", `{"id":"sales","name":"Sales"}`); c != http.StatusOK {
		t.Fatalf("agent-add: %d", c)
	}
	if c := queue("agent-add", "config", `{"id":"sales"}`); c != http.StatusBadRequest {
		t.Errorf("agent-add wrong skill: %d", c)
	}
	if c := queue("agent-delete", "agent", `{"confirm":{"x":1}}`); c != http.StatusBadRequest {
		t.Errorf("agent-delete nested: %d", c)
	}
	if c := queue("secret-key", "config", "x"); c != http.StatusBadRequest {
		t.Errorf("secret-key body: %d", c)
	}
	// A claim reports whether the admin allows writes.
	rec := h.claimOwnerSkills("claude")
	if !strings.Contains(rec.Body.String(), `"writeEnabled":true`) {
		t.Fatalf("claim: %s", rec.Body.String())
	}
}
