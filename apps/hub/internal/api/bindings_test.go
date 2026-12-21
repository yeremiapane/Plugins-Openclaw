package api

import (
	"net/http"
	"testing"

	"github.com/openclaw/superlink/hub/internal/auth"
)

type bindBody struct {
	AgentID   string          `json:"agentId"`
	LiveGuard auth.GuardProof `json:"liveGuard"`
}

func TestBindingsLifecycleAndEnforcement(t *testing.T) {
	h := newAPIHarness(t)

	// No bindings yet: enforcement is off, any declared agent is allowed.
	if c := h.do(http.MethodPost, "/v1/conversations", testOwnerToken, initiateRequest{
		PeerID: "peer_1", Question: "hi", AgentID: "anyone", LiveGuard: h.liveGuardProof("conversation.initiate", TurnResource("peer_1", "hi", "anyone", nil)),
	}).Code; c != http.StatusCreated {
		t.Fatalf("open before any binding: %d", c)
	}

	// Needs the live guard.
	w := h.do(http.MethodPost, "/v1/peers/peer_1/bindings", testOwnerToken, bindBody{AgentID: "mira"})
	if w.Code != http.StatusForbidden {
		t.Fatalf("set without guard: %d", w.Code)
	}
	// Bad agent id.
	w = h.do(http.MethodPost, "/v1/peers/peer_1/bindings", testOwnerToken, bindBody{AgentID: "Bad Agent!", LiveGuard: h.liveGuardProof("binding.set", "peer_1")})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("bad agent: %d", w.Code)
	}
	// A proof for another action is rejected.
	w = h.do(http.MethodPost, "/v1/peers/peer_1/bindings", testOwnerToken, bindBody{AgentID: "mira", LiveGuard: h.liveGuardProof("peer.tag", "peer_1")})
	if w.Code != http.StatusForbidden {
		t.Fatalf("wrong-action proof: %d", w.Code)
	}
	w = h.do(http.MethodPost, "/v1/peers/peer_1/bindings", testOwnerToken, bindBody{AgentID: "mira", LiveGuard: h.liveGuardProof("binding.set", "peer_1")})
	if w.Code != http.StatusOK {
		t.Fatalf("set: %d %s", w.Code, w.Body.String())
	}
	w = h.do(http.MethodPost, "/v1/peers/peer_1/bindings", testOwnerToken, bindBody{AgentID: "zed", LiveGuard: h.liveGuardProof("binding.set", "peer_1")})
	if w.Code != http.StatusOK {
		t.Fatalf("set second: %d", w.Code)
	}
	w = h.do(http.MethodGet, "/v1/bindings", testOwnerToken, nil)
	if w.Code != http.StatusOK || !contains(w.Body.String(), `"agentId":"mira"`) {
		t.Fatalf("list: %d %s", w.Code, w.Body.String())
	}

	// Enforcement: bound agent passes, unbound agent is denied, no agent is unchanged.
	ask := func(agent string) int {
		return h.do(http.MethodPost, "/v1/conversations", testOwnerToken, initiateRequest{
			PeerID: "peer_1", Question: "hi", AgentID: agent, LiveGuard: h.liveGuardProof("conversation.initiate", TurnResource("peer_1", "hi", agent, nil)),
		}).Code
	}
	if c := ask("mira"); c != http.StatusCreated {
		t.Fatalf("bound agent: %d", c)
	}
	if c := ask("rogue"); c != http.StatusForbidden {
		t.Fatalf("unbound agent: %d", c)
	}
	if c := ask(""); c != http.StatusCreated {
		t.Fatalf("no agent: %d", c)
	}

	// Remove, then the agent is denied; removing twice is 404.
	w = h.do(http.MethodPost, "/v1/peers/peer_1/bindings/remove", testOwnerToken, bindBody{AgentID: "mira", LiveGuard: h.liveGuardProof("binding.remove", "peer_1")})
	if w.Code != http.StatusOK {
		t.Fatalf("remove: %d", w.Code)
	}
	if c := ask("mira"); c != http.StatusForbidden {
		t.Fatalf("after remove: %d", c)
	}
	w = h.do(http.MethodPost, "/v1/peers/peer_1/bindings/remove", testOwnerToken, bindBody{AgentID: "mira", LiveGuard: h.liveGuardProof("binding.remove", "peer_1")})
	if w.Code != http.StatusNotFound {
		t.Fatalf("remove again: %d", w.Code)
	}
	// Removing the last binding switches enforcement off again.
	h.do(http.MethodPost, "/v1/peers/peer_1/bindings/remove", testOwnerToken, bindBody{AgentID: "zed", LiveGuard: h.liveGuardProof("binding.remove", "peer_1")})
	if c := ask("mira"); c != http.StatusCreated {
		t.Fatalf("no bindings left: %d", c)
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
