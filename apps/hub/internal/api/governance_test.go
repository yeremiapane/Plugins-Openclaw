package api

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func setPolicy(h *apiHarness, linkID string, policy map[string]any) *httptestResp {
	raw, _ := json.Marshal(policy)
	var pol domain.LinkPolicy
	_ = json.Unmarshal(raw, &pol)
	res := linkID
	if norm, err := pol.Normalize(); err == nil {
		res = LinkPolicyResource(linkID, norm)
	}
	w := h.do(http.MethodPost, "/v1/links/"+linkID+"/policy", testOwnerToken, map[string]any{
		"policy": policy, "reason": "test", "liveGuard": h.liveGuardProof("link.policy", res),
	})
	return &httptestResp{w.Code, w.Body.String()}
}

func linkWithPolicy(t *testing.T, h *apiHarness, policy map[string]any) domain.PeerLink {
	t.Helper()
	var l domain.PeerLink
	_ = json.Unmarshal([]byte(setLink(h, "peer_1", "peer_2", "both").Body), &l)
	if r := setPolicy(h, l.ID, policy); r.Code != http.StatusOK {
		t.Fatalf("policy: %d %s", r.Code, r.Body)
	}
	return l
}

func askWith(h *apiHarness, q string, refs ...map[string]any) (int, string) {
	h.peerAuth.peerID = "peer_1"
	body := map[string]any{"toPeerId": "peer_2", "question": q}
	if len(refs) > 0 {
		body["attachments"] = refs
	}
	w := h.do(http.MethodPost, "/v1/peer/links/ask", "", body)
	return w.Code, w.Body.String()
}

func TestLinkPolicyNeedsLiveProofAndValidInput(t *testing.T) {
	h := linkFixture(t)
	l := linkWithPolicy(t, h, map[string]any{"maxMessagesPerHour": 5})
	path := "/v1/links/" + l.ID + "/policy"
	if w := h.do(http.MethodPost, path, testOwnerToken, map[string]any{"policy": map[string]any{"maxMessagesPerHour": 1}, "reason": "x"}); w.Code != http.StatusForbidden {
		t.Fatalf("no proof must be refused, got %d", w.Code)
	}
	if r := setPolicy(h, l.ID, map[string]any{"maxQuestionBytes": 3}); r.Code != http.StatusBadRequest {
		t.Fatalf("a useless limit must be refused: %d", r.Code)
	}
	if r := setPolicy(h, "link_missing_one_aaaaaaaaaa", map[string]any{}); r.Code != http.StatusNotFound && r.Code != http.StatusBadRequest {
		t.Fatalf("unknown link: %d", r.Code)
	}
	if !strings.Contains(strings.Join(auditActions(h), ","), "link.policy:allow") {
		t.Fatal("a policy change must be audited")
	}
}

func TestLinkPolicyEnforcesLimits(t *testing.T) {
	h := linkFixture(t)
	linkWithPolicy(t, h, map[string]any{"maxQuestionBytes": 64, "allowedMimeTypes": []string{"text/*"}, "maxAttachmentBytes": 10, "maxMessagesPerHour": 3})

	if c, _ := askWith(h, strings.Repeat("x", 65)); c != http.StatusForbidden {
		t.Fatalf("too long a question: %d", c)
	}
	sum := sha256.Sum256([]byte("hi"))
	ref := func(mime string, data string) map[string]any {
		s := sha256.Sum256([]byte(data))
		return map[string]any{"data": base64.StdEncoding.EncodeToString([]byte(data)), "mimeType": mime, "sizeBytes": len(data), "sha256": hex.EncodeToString(s[:])}
	}
	_ = sum
	c, body := askWith(h, "ok", ref("application/zip", "hi"))
	if c != http.StatusForbidden || !strings.Contains(body, "file type") {
		t.Fatalf("mime must be refused with a reason: %d %s", c, body)
	}
	if c, body := askWith(h, "ok", ref("text/plain", "this is longer than ten bytes")); c != http.StatusForbidden || !strings.Contains(body, "larger") {
		t.Fatalf("a big file must be refused: %d %s", c, body)
	}
	// Refusals above did not use up the hourly allowance; three good ones fit.
	for i := 0; i < 3; i++ {
		if c, b := askWith(h, "ok", ref("text/plain", "hi")); c != http.StatusCreated {
			t.Fatalf("message %d: %d %s", i, c, b)
		}
	}
	c, body = askWith(h, "one too many")
	if c != http.StatusTooManyRequests || !strings.Contains(body, "hourly") {
		t.Fatalf("the fourth must hit the cap: %d %s", c, body)
	}
	// A follow-up counts too.
	if w := h.do(http.MethodPost, "/v1/peer/links/conversations/conv_link/ask", "", map[string]any{"question": "more"}); w.Code != http.StatusTooManyRequests {
		t.Fatalf("follow-up past the cap: %d", w.Code)
	}
	// The other peer has its own allowance.
	h.peerAuth.peerID = "peer_2"
	if w := h.do(http.MethodPost, "/v1/peer/links/ask", "", map[string]any{"toPeerId": "peer_1", "question": "hi"}); w.Code != http.StatusCreated {
		t.Fatalf("the other direction has its own count: %d", w.Code)
	}
	if !strings.Contains(strings.Join(auditActions(h), ","), "link.ask:deny") {
		t.Fatal("refusals must be audited")
	}
}

func TestLinkPolicyActiveHours(t *testing.T) {
	h := linkFixture(t)
	now := time.Now().UTC()
	out := func(from time.Time) map[string]any {
		return map[string]any{"activeHours": map[string]any{
			"start": from.Add(2 * time.Hour).Format("15:04"), "end": from.Add(3 * time.Hour).Format("15:04"), "timezone": "UTC",
		}}
	}
	l := linkWithPolicy(t, h, out(now))
	c, body := askWith(h, "hi")
	if c != http.StatusForbidden || !strings.Contains(body, "hours") {
		t.Fatalf("outside the window: %d %s", c, body)
	}
	// A window around now lets it through; an empty policy lifts everything.
	in := map[string]any{"activeHours": map[string]any{
		"start": now.Add(-2 * time.Hour).Format("15:04"), "end": now.Add(2 * time.Hour).Format("15:04"), "timezone": "UTC",
	}}
	if now.Hour() < 2 || now.Hour() > 21 { // the window would wrap past midnight; test the clear path instead
		in = map[string]any{}
	}
	if r := setPolicy(h, l.ID, in); r.Code != http.StatusOK {
		t.Fatalf("set: %d %s", r.Code, r.Body)
	}
	if c, b := askWith(h, "hi"); c != http.StatusCreated {
		t.Fatalf("inside the window: %d %s", c, b)
	}
	if r := setPolicy(h, l.ID, map[string]any{}); r.Code != http.StatusOK {
		t.Fatal("clear")
	}
}

func TestGovernanceSetAndDrift(t *testing.T) {
	h := linkFixture(t)
	if w := h.do(http.MethodGet, "/v1/governance", testOwnerToken, nil); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"approvedSkills":[]`) {
		t.Fatalf("empty policy: %d %s", w.Code, w.Body)
	}
	set := func(body map[string]any, proof bool) *httptestResp {
		body["reason"] = "test"
		if proof {
			g := domain.Governance{}
			if v, ok := body["approvedSkills"].([]string); ok {
				g.ApprovedSkills = v
			}
			if v, ok := body["approvedModels"].([]string); ok {
				g.ApprovedModels = v
			}
			if v, ok := body["auditRetentionDays"].(int); ok {
				g.AuditRetentionDays = v
			}
			if v, ok := body["messageRetentionDays"].(int); ok {
				g.MessageRetentionDays = v
			}
			if v, ok := body["maskExports"].(bool); ok {
				g.MaskExports = v
			}
			res := governanceBinding
			if norm, err := g.Normalize(); err == nil {
				res = GovernanceResource(norm)
			}
			body["liveGuard"] = h.liveGuardProof("governance.set", res)
		}
		w := h.do(http.MethodPost, "/v1/governance", testOwnerToken, body)
		return &httptestResp{w.Code, w.Body.String()}
	}
	if r := set(map[string]any{"approvedSkills": []string{"weather"}}, false); r.Code != http.StatusForbidden {
		t.Fatalf("no proof: %d", r.Code)
	}
	if r := set(map[string]any{"approvedSkills": []string{"bad name"}}, true); r.Code != http.StatusBadRequest {
		t.Fatalf("bad name: %d", r.Code)
	}
	if r := set(map[string]any{"auditRetentionDays": 2}, true); r.Code != http.StatusBadRequest {
		t.Fatalf("a retention under a week: %d", r.Code)
	}
	if r := set(map[string]any{"approvedSkills": []string{"weather"}, "approvedModels": []string{"claude-opus"}, "auditRetentionDays": 90, "maskExports": true}, true); r.Code != http.StatusOK {
		t.Fatalf("set: %d %s", r.Code, r.Body)
	}
	ctx := context.Background()
	_ = h.bindings.ReplaceOwnerAgents(ctx, testOwnerID, "openclaw", []domain.AgentInfo{{ID: "main", Runtime: "openclaw", Model: "claude-opus", Skills: []domain.SkillInfo{{Name: "weather"}, {Name: "shell"}}}})
	if _, err := h.bindings.CreatePeer(ctx, domain.Peer{ID: "peer_2", OwnerID: testOwnerID, Label: "second", Status: domain.PeerActive, CreatedAt: h.clock.Now()}); err != nil {
		t.Fatal(err)
	}
	_ = h.bindings.ReplacePeerAgents(ctx, "peer_2", []domain.AgentInfo{{ID: "x", Model: "gpt-x"}})
	w := h.do(http.MethodGet, "/v1/governance/drift", testOwnerToken, nil)
	var out struct {
		Enforced bool
		Drift    []domain.DriftItem
	}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	if w.Code != http.StatusOK || !out.Enforced || len(out.Drift) != 2 {
		t.Fatalf("drift: %d %s", w.Code, w.Body)
	}
	if out.Drift[0].Subject != "owner" || out.Drift[0].Name != "shell" || out.Drift[1].Subject != "peer_2" || out.Drift[1].Name != "gpt-x" {
		t.Fatalf("drift items: %+v", out.Drift)
	}
	if !strings.Contains(strings.Join(auditActions(h), ","), "governance.set:allow") {
		t.Fatal("a governance change must be audited")
	}
	if w := h.do(http.MethodGet, "/v1/governance", "", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous: %d", w.Code)
	}
}

func TestMaskAudit(t *testing.T) {
	rows := []domain.AuditEvent{{ID: "a", Metadata: json.RawMessage(`{"note":"mail jane@example.com","n":{"p":"call +62 878 9111 8222"},"list":["sk_0123456789abcdef0123456789abcdef"]}`)}, {ID: "b"}, {ID: "c", Metadata: json.RawMessage(`not json`)}}
	maskAudit(rows)
	got := string(rows[0].Metadata)
	for _, leak := range []string{"jane@", "9111", "0123456789abcdef"} {
		if strings.Contains(got, leak) {
			t.Errorf("masked metadata still leaks %q: %s", leak, got)
		}
	}
	if string(rows[2].Metadata) != "not json" || rows[1].Metadata != nil {
		t.Error("unparseable or empty metadata must be left alone")
	}
}
