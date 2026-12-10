package api

import (
	"context"
	"net/http"
	"testing"

	"github.com/openclaw/superlink/hub/internal/domain"
)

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
	w := h.do(http.MethodPost, "/v1/agents", testOwnerToken, body{Agents: []agent{{ID: "Main", Name: "Utama"}, {ID: "superuser", Name: "Asisten"}}})
	if w.Code != http.StatusOK {
		t.Fatalf("owner report: %d %s", w.Code, w.Body.String())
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
	h.do(http.MethodPost, "/v1/agents", testOwnerToken, body{Agents: []agent{{ID: "main"}}})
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
