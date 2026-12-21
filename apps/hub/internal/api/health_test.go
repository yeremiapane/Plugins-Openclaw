package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func issue(key, kind, sev, subject, code string) map[string]any {
	return map[string]any{"key": key, "kind": kind, "severity": sev, "subject": subject, "code": code, "message": subject + " needs attention"}
}

func listHealth(t *testing.T, h *apiHarness) (issues []domain.HealthIssue, open, unacked int) {
	t.Helper()
	w := h.doRaw(http.MethodGet, "/v1/health", testOwnerToken, nil, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("list: %d", w.Code)
	}
	var out struct {
		Issues  []domain.HealthIssue `json:"issues"`
		Open    int                  `json:"open"`
		Unacked int                  `json:"unacked"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out.Issues, out.Open, out.Unacked
}

func TestHealthReportAckAndResolve(t *testing.T) {
	h := newAPIHarness(t)

	wa := issue("channel:whatsapp", "channel", "error", "WhatsApp", "disconnected")
	oa := issue("auth:openai", "auth", "warn", "OpenAI login", "expiring")
	if w := h.do(http.MethodPost, "/v1/peer/health", "", map[string]any{"issues": []any{wa, oa}}); w.Code != http.StatusOK {
		t.Fatalf("peer report: %d %s", w.Code, w.Body)
	}
	// The owner's own machine reports under peerId "".
	if w := h.do(http.MethodPost, "/v1/health", testOwnerToken, map[string]any{"issues": []any{wa}}); w.Code != http.StatusOK {
		t.Fatalf("owner report: %d", w.Code)
	}
	list, open, unacked := listHealth(t, h)
	if len(list) != 3 || open != 3 || unacked != 3 {
		t.Fatalf("after reports: %d issues, open %d, unacked %d", len(list), open, unacked)
	}
	peers := map[string]int{}
	for _, i := range list {
		peers[i.PeerID]++
	}
	if peers["peer_1"] != 2 || peers[""] != 1 {
		t.Fatalf("issues are attributed to the wrong machine: %v", peers)
	}

	// Acknowledge needs a live-guard proof bound to the issue id.
	var target domain.HealthIssue
	for _, i := range list {
		if i.PeerID == "peer_1" && i.Key == "channel:whatsapp" {
			target = i
		}
	}
	path := "/v1/health/" + target.ID + "/ack"
	if w := h.do(http.MethodPost, path, testOwnerToken, map[string]any{}); w.Code != http.StatusForbidden {
		t.Fatalf("ack without proof: %d", w.Code)
	}
	if w := h.do(http.MethodPost, path, testOwnerToken, map[string]any{"reason": "seen", "liveGuard": h.liveGuardProof("health.ack", "hlt_000000000000000000000000")}); w.Code != http.StatusForbidden {
		t.Fatalf("ack with a proof for another issue: %d", w.Code)
	}
	if w := h.do(http.MethodPost, "/v1/health/not-an-id/ack", testOwnerToken, map[string]any{}); w.Code != http.StatusBadRequest {
		t.Fatalf("bad id: %d", w.Code)
	}
	if w := h.do(http.MethodPost, path, testOwnerToken, map[string]any{"reason": "seen", "liveGuard": h.liveGuardProof("health.ack", target.ID)}); w.Code != http.StatusOK {
		t.Fatalf("ack: %d %s", w.Code, w.Body)
	}
	if _, _, unacked = listHealth(t, h); unacked != 2 {
		t.Fatalf("unacked after ack: %d", unacked)
	}

	// A fresh snapshot without the WhatsApp issue resolves it; the ack is irrelevant.
	if w := h.do(http.MethodPost, "/v1/peer/health", "", map[string]any{"issues": []any{oa}}); w.Code != http.StatusOK {
		t.Fatalf("second report: %d", w.Code)
	}
	list, open, _ = listHealth(t, h)
	if open != 2 || len(list) != 3 {
		t.Fatalf("after resolve: %d issues, open %d", len(list), open)
	}
	for _, i := range list {
		if i.ID == target.ID && i.ResolvedAt == nil {
			t.Fatal("a vanished issue must be marked resolved")
		}
	}
	if w := h.do(http.MethodPost, path, testOwnerToken, map[string]any{"reason": "seen", "liveGuard": h.liveGuardProof("health.ack", target.ID)}); w.Code != http.StatusNotFound {
		t.Fatalf("ack of a resolved issue: %d", w.Code)
	}

	// When it fails again it reopens as new and un-acknowledged.
	if w := h.do(http.MethodPost, "/v1/peer/health", "", map[string]any{"issues": []any{wa, oa}}); w.Code != http.StatusOK {
		t.Fatalf("third report: %d", w.Code)
	}
	list, open, unacked = listHealth(t, h)
	if open != 3 || unacked != 3 {
		t.Fatalf("reopen: open %d unacked %d", open, unacked)
	}
	for _, i := range list {
		if i.ID == target.ID && (i.ResolvedAt != nil || i.AckedAt != nil) {
			t.Fatalf("a reopened issue must be open and unacknowledged: %+v", i)
		}
	}
}

func TestHealthSeverityWorseningClearsAck(t *testing.T) {
	h := newAPIHarness(t)
	soon := issue("auth:xai", "auth", "warn", "xAI login", "expiring")
	if w := h.do(http.MethodPost, "/v1/health", testOwnerToken, map[string]any{"issues": []any{soon}}); w.Code != http.StatusOK {
		t.Fatal(w.Code)
	}
	id := domain.HealthIssueID(testOwnerID, "", "auth:xai")
	if w := h.do(http.MethodPost, "/v1/health/"+id+"/ack", testOwnerToken, map[string]any{"reason": "seen", "liveGuard": h.liveGuardProof("health.ack", id)}); w.Code != http.StatusOK {
		t.Fatalf("ack: %d", w.Code)
	}
	// Same severity again keeps the ack.
	_ = h.do(http.MethodPost, "/v1/health", testOwnerToken, map[string]any{"issues": []any{soon}})
	if _, _, unacked := listHealth(t, h); unacked != 0 {
		t.Fatalf("ack must survive a repeat report: %d", unacked)
	}
	// Expiring turns into expired: the admin must see it again.
	expired := issue("auth:xai", "auth", "error", "xAI login", "expired")
	_ = h.do(http.MethodPost, "/v1/health", testOwnerToken, map[string]any{"issues": []any{expired}})
	if _, _, unacked := listHealth(t, h); unacked != 1 {
		t.Fatalf("a worse severity must clear the ack: %d", unacked)
	}
}

func TestHealthReportValidation(t *testing.T) {
	h := newAPIHarness(t)
	good := issue("channel:whatsapp", "channel", "error", "WhatsApp", "disconnected")
	cases := map[string]map[string]any{
		"bad kind":     issue("k", "weather", "error", "x", "c"),
		"bad severity": issue("k", "channel", "fatal", "x", "c"),
		"bad key":      issue("has space", "channel", "error", "x", "c"),
		"bad code":     issue("k", "channel", "error", "x", "Bad Code"),
		"empty":        issue("k", "channel", "error", "  ", "c"),
		"control char": issue("k", "channel", "error", "line\nbreak", "c"),
		"too long":     issue("k", "channel", "error", strings.Repeat("x", 201), "c"),
	}
	for name, bad := range cases {
		if w := h.do(http.MethodPost, "/v1/health", testOwnerToken, map[string]any{"issues": []any{good, bad}}); w.Code != http.StatusBadRequest {
			t.Errorf("%s: want 400, got %d", name, w.Code)
		}
	}
	many := make([]any, 0, 51)
	for i := 0; i < 51; i++ {
		many = append(many, issue("k"+string(rune('a'+i%26))+string(rune('a'+i/26)), "channel", "warn", "x", "c"))
	}
	if w := h.do(http.MethodPost, "/v1/health", testOwnerToken, map[string]any{"issues": many}); w.Code != http.StatusBadRequest {
		t.Errorf("51 issues: %d", w.Code)
	}
	// Nothing from the rejected reports was stored.
	if list, _, _ := listHealth(t, h); len(list) != 0 {
		t.Fatalf("rejected reports stored %d issues", len(list))
	}
	// An empty snapshot is valid: it means "everything is fine".
	if w := h.do(http.MethodPost, "/v1/health", testOwnerToken, map[string]any{"issues": []any{}}); w.Code != http.StatusOK {
		t.Fatalf("empty snapshot: %d", w.Code)
	}
	// The owner routes need the owner token.
	if w := h.do(http.MethodGet, "/v1/health", "", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("list without token: %d", w.Code)
	}
}
