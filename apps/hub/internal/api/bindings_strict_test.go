package api

import (
	"net/http"
	"testing"
)

func TestBindingsStrictDeniesWithoutBinding(t *testing.T) {
	testBindingsStrict = true
	t.Cleanup(func() { testBindingsStrict = false })
	h := newAPIHarness(t)
	ask := func(agent string) int {
		return h.do(http.MethodPost, "/v1/conversations", testOwnerToken, initiateRequest{
			PeerID: "peer_1", Question: "hi", AgentID: agent, LiveGuard: h.liveGuardProof("conversation.initiate", TurnResource("peer_1", "hi", agent, nil)),
		}).Code
	}
	// No bindings at all: everything is denied, including a request with no agentId.
	if c := ask("anyone"); c != http.StatusForbidden {
		t.Fatalf("no bindings, strict, agent: %d", c)
	}
	if c := ask(""); c != http.StatusBadRequest {
		t.Fatalf("no bindings, strict, no agent: %d", c)
	}
	w := h.do(http.MethodPost, "/v1/peers/peer_1/bindings", testOwnerToken, bindBody{AgentID: "mira", LiveGuard: h.liveGuardProof("binding.set", "peer_1")})
	if w.Code != http.StatusOK {
		t.Fatalf("set: %d", w.Code)
	}
	if c := ask("mira"); c != http.StatusCreated {
		t.Fatalf("bound: %d", c)
	}
	w = h.do(http.MethodPost, "/v1/peers/peer_1/bindings/remove", testOwnerToken, bindBody{AgentID: "mira", LiveGuard: h.liveGuardProof("binding.remove", "peer_1")})
	if w.Code != http.StatusOK {
		t.Fatalf("remove: %d", w.Code)
	}
	// The last binding is gone: strict mode keeps denying (the legacy mode would open up).
	if c := ask("mira"); c != http.StatusForbidden {
		t.Fatalf("after removing last binding: %d", c)
	}
}
