package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func postOwnerAgents(h *apiHarness, runtime string, agents any, ids []string) *httptest.ResponseRecorder {
	h.t.Helper()
	rt := runtime
	if rt == "" {
		rt = "openclaw"
	}
	body := map[string]any{
		"agents":    agents,
		"liveGuard": h.liveGuardProof("agents.report", AgentReportResource(rt, ids)),
	}
	if runtime != "" {
		body["runtime"] = runtime
	}
	return h.do(http.MethodPost, "/v1/agents", testOwnerToken, body)
}

func TestAgentDirectoryReportAndList(t *testing.T) {
	h := newAPIHarness(t)
	if _, err := h.bindings.CreatePeer(context.Background(), domain.Peer{ID: "peer_1", OwnerID: testOwnerID, Status: domain.PeerActive}); err != nil {
		t.Fatal(err)
	}

	type agent struct {
		ID          string `json:"id"`
		Name        string `json:"name"`
		Description string `json:"description,omitempty"`
	}
	type body struct {
		Agents []agent `json:"agents"`
	}

	// Owner report: ids are lower-cased and must be valid binding ids.
	agents := []agent{{ID: "Main", Name: "Utama"}, {ID: "superuser", Name: "Asisten"}}
	if w := h.do(http.MethodPost, "/v1/agents", testOwnerToken, body{Agents: agents}); w.Code != http.StatusForbidden {
		t.Fatalf("unsigned owner report: %d", w.Code)
	}
	w := postOwnerAgents(h, "", agents, []string{"main", "superuser"})
	if w.Code != http.StatusOK {
		t.Fatalf("owner report: %d %s", w.Code, w.Body.String())
	}
	if w = postOwnerAgents(h, "", agents, []string{"other"}); w.Code != http.StatusForbidden {
		t.Fatalf("proof for other ids: %d", w.Code)
	}
	if w = h.do(http.MethodPost, "/v1/agents", testOwnerToken, body{Agents: []agent{{ID: "bad id!"}}}); w.Code != http.StatusBadRequest {
		t.Fatalf("bad owner id: %d", w.Code)
	}

	// Peer report authenticates as the peer (harness fake returns peer_1).
	if w = h.doRaw(http.MethodPost, "/v1/peer/agents", "", []byte(`{"agents":[{"id":"hermes-b7cf","name":"Hermes","description":"general"}]}`), map[string]string{"Content-Type": "application/json"}); w.Code != http.StatusOK {
		t.Fatalf("peer report: %d %s", w.Code, w.Body.String())
	}
	if w = h.doRaw(http.MethodPost, "/v1/peer/agents", "", []byte(`{"agents":[{"id":"has space"}]}`), map[string]string{"Content-Type": "application/json"}); w.Code != http.StatusBadRequest {
		t.Fatalf("bad peer id: %d", w.Code)
	}

	w = h.do(http.MethodGet, "/v1/agents", testOwnerToken, nil)
	got := w.Body.String()
	if w.Code != http.StatusOK || !contains(got, `"id":"main"`) || !contains(got, `"id":"superuser"`) || !contains(got, `"hermes-b7cf"`) {
		t.Fatalf("list: %d %s", w.Code, got)
	}

	// A new report replaces the old list.
	postOwnerAgents(h, "", []agent{{ID: "main"}}, []string{"main"})
	got = h.do(http.MethodGet, "/v1/agents", testOwnerToken, nil).Body.String()
	if contains(got, `"superuser"`) {
		t.Fatalf("stale owner agent kept: %s", got)
	}

	// Too many agents is rejected.
	many := make([]agent, 51)
	for i := range many {
		many[i] = agent{ID: "a" + string(rune('a'+i%26)) + string(rune('a'+i/26))}
	}
	if w = h.do(http.MethodPost, "/v1/agents", testOwnerToken, body{Agents: many}); w.Code != http.StatusBadRequest {
		t.Fatalf("51 agents: %d", w.Code)
	}
}

func TestAgentDirectoryRuntimeScopedReplaceAndSkills(t *testing.T) {
	h := newAPIHarness(t)
	type skill struct {
		Name        string `json:"name"`
		Description string `json:"description,omitempty"`
	}
	type agent struct {
		ID     string  `json:"id"`
		Name   string  `json:"name,omitempty"`
		Skills []skill `json:"skills,omitempty"`
	}
	post := func(runtime string, agents []agent, ids []string) int {
		return postOwnerAgents(h, runtime, agents, ids).Code
	}
	if c := post("", []agent{{ID: "main", Name: "Main", Skills: []skill{{Name: "web", Description: "search"}}}}, []string{"main"}); c != http.StatusOK {
		t.Fatalf("openclaw default: %d", c)
	}
	if c := post("claude", []agent{{ID: "claude-coder", Name: "coder"}}, []string{"claude-coder"}); c != http.StatusOK {
		t.Fatalf("claude: %d", c)
	}
	// A second openclaw report must not erase the claude rows.
	if c := post("openclaw", []agent{{ID: "main", Name: "Main"}}, []string{"main"}); c != http.StatusOK {
		t.Fatalf("openclaw again: %d", c)
	}
	list, err := h.bindings.ListOwnerAgents(context.Background(), testOwnerID)
	if err != nil || len(list) != 2 {
		t.Fatalf("want 2 agents across runtimes, got %v %v", list, err)
	}
	// Re-reporting claude with nothing clears only claude. The proof covers the runtime alone.
	if c := post("claude", []agent{}, nil); c != http.StatusOK {
		t.Fatalf("claude clear: %d", c)
	}
	if list, _ = h.bindings.ListOwnerAgents(context.Background(), testOwnerID); len(list) != 1 || list[0].Runtime != "openclaw" {
		t.Fatalf("after clearing claude: %v", list)
	}
	if c := post("bogus", []agent{}, nil); c != http.StatusBadRequest {
		t.Fatalf("unknown runtime: %d", c)
	}
	if c := post("claude", []agent{{ID: "x", Skills: []skill{{Name: ""}}}}, []string{"x"}); c != http.StatusBadRequest {
		t.Fatalf("empty skill name: %d", c)
	}
}

func TestPeerReportsServiceState(t *testing.T) {
	h := newAPIHarness(t)
	hdr := map[string]string{"Content-Type": "application/json"}
	for _, ok := range []string{"installed", "removed", "unavailable", "error"} {
		w := h.doRaw(http.MethodPost, "/v1/peer/service-state", "", []byte(`{"state":"`+ok+`"}`), hdr)
		if w.Code != http.StatusOK || h.enroll.serviceState != ok {
			t.Fatalf("%s: %d (stored %q)", ok, w.Code, h.enroll.serviceState)
		}
	}
	h.enroll.serviceState = ""
	for _, bad := range []string{`{"state":"anything else"}`, `{"state":""}`, `{}`} {
		if w := h.doRaw(http.MethodPost, "/v1/peer/service-state", "", []byte(bad), hdr); w.Code != http.StatusBadRequest || h.enroll.serviceState != "" {
			t.Fatalf("%s = %d (stored %q)", bad, w.Code, h.enroll.serviceState)
		}
	}
}
