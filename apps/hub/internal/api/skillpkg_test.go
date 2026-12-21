package api

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func gz(t *testing.T, payload string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	_, _ = w.Write([]byte(payload))
	_ = w.Close()
	return b.Bytes()
}

func uploadPackage(h *apiHarness, bearer string, body []byte) (int, map[string]any) {
	w := h.doRaw(http.MethodPost, "/v1/skill-packages", bearer, body, map[string]string{"Content-Type": "application/gzip"})
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

func TestSkillPackageUploadAndDownload(t *testing.T) {
	h := newAPIHarness(t)
	data := gz(t, "tar bytes would go here")
	if code, _ := uploadPackage(h, "", data); code != http.StatusUnauthorized {
		t.Fatalf("no token: %d", code)
	}
	if code, _ := uploadPackage(h, testOwnerToken, []byte("not a gzip")); code != http.StatusBadRequest {
		t.Fatalf("a non-gzip body must be refused: %d", code)
	}
	if code, _ := uploadPackage(h, testOwnerToken, nil); code != http.StatusBadRequest {
		t.Fatalf("an empty body must be refused: %d", code)
	}
	code, out := uploadPackage(h, testOwnerToken, data)
	if code != http.StatusOK {
		t.Fatalf("upload: %d", code)
	}
	id, _ := out["id"].(string)
	if !domain.ValidSkillPackageID(id) || out["size"].(float64) != float64(len(data)) || len(out["sha256"].(string)) != 64 {
		t.Fatalf("response: %v", out)
	}

	// The owner and a peer of that owner can download it, byte for byte.
	for _, path := range []string{"/v1/skill-packages/" + id, "/v1/peer/skill-packages/" + id} {
		w := h.doRaw(http.MethodGet, path, testOwnerToken, nil, nil)
		if w.Code != http.StatusOK || !bytes.Equal(w.Body.Bytes(), data) {
			t.Fatalf("%s: %d", path, w.Code)
		}
		if w.Header().Get("X-Content-SHA256") != out["sha256"] {
			t.Fatalf("%s: digest header %q", path, w.Header().Get("X-Content-SHA256"))
		}
	}
	// A malformed id never reaches storage.
	if w := h.doRaw(http.MethodGet, "/v1/skill-packages/..%2f..%2fetc", testOwnerToken, nil, nil); w.Code != http.StatusNotFound {
		t.Fatalf("bad id: %d", w.Code)
	}
}

func TestSkillPackageIsOwnerBoundAndExpires(t *testing.T) {
	h := newAPIHarness(t)
	ctx := context.Background()
	// Someone else's package: a peer of this owner must not be able to fetch it.
	foreign := domain.SkillPackage{ID: domain.NewID(domain.PrefixSkillPackage), OwnerID: "own_other", SHA256: strings.Repeat("a", 64), Size: 3, CreatedAt: time.Now(), ExpiresAt: time.Now().Add(time.Hour)}
	if err := h.bindings.CreateSkillPackage(ctx, foreign); err != nil {
		t.Fatal(err)
	}
	if w := h.doRaw(http.MethodGet, "/v1/peer/skill-packages/"+foreign.ID, testOwnerToken, nil, nil); w.Code != http.StatusNotFound {
		t.Fatalf("foreign package: %d", w.Code)
	}
	expired := domain.SkillPackage{ID: domain.NewID(domain.PrefixSkillPackage), OwnerID: testOwnerID, SHA256: strings.Repeat("b", 64), Size: 3, CreatedAt: time.Now().Add(-time.Hour), ExpiresAt: time.Now().Add(-time.Minute)}
	if err := h.bindings.CreateSkillPackage(ctx, expired); err != nil {
		t.Fatal(err)
	}
	if w := h.doRaw(http.MethodGet, "/v1/skill-packages/"+expired.ID, testOwnerToken, nil, nil); w.Code != http.StatusNotFound {
		t.Fatalf("expired package: %d", w.Code)
	}
}

func TestSkillPackageUploadStopsAtTheLiveCap(t *testing.T) {
	h := newAPIHarness(t)
	ctx := context.Background()
	now := time.Now()
	for i := 0; i < domain.MaxLiveSkillPackages; i++ {
		p := domain.SkillPackage{
			ID: domain.NewID(domain.PrefixSkillPackage), OwnerID: testOwnerID, SHA256: strings.Repeat("c", 64),
			Size: 1, CreatedAt: now, ExpiresAt: now.Add(time.Hour),
		}
		if err := h.bindings.CreateSkillPackage(ctx, p); err != nil {
			t.Fatal(err)
		}
	}
	if code, _ := uploadPackage(h, testOwnerToken, gz(t, "one more")); code != http.StatusTooManyRequests {
		t.Fatalf("over the live cap: %d", code)
	}
}

func TestSkillCommandAcceptsOnlyAnOwnedPackageSource(t *testing.T) {
	h := newAPIHarness(t)
	ctx := context.Background()
	if err := h.bindings.ReplaceOwnerAgents(ctx, testOwnerID, "claude", []domain.AgentInfo{{ID: "claude-code", Name: "Claude Code", Runtime: "claude"}}); err != nil {
		t.Fatal(err)
	}
	_, out := uploadPackage(h, testOwnerToken, gz(t, "x"))
	id := out["id"].(string)
	queue := func(source string) int {
		b := skillBody{AgentID: "claude-code", Op: "inspect", Skill: "scan", Content: source}
		b.LiveGuard = h.liveGuardProof("skill.manage", SkillGuardResource("", "claude-code", "inspect", "scan", source))
		return h.do(http.MethodPost, "/v1/skill-commands", testOwnerToken, b).Code
	}
	if c := queue("pkg:" + id); c != http.StatusOK {
		t.Fatalf("own package: %d", c)
	}
	if c := queue("pkg:" + id + "#path=skills/notes"); c != http.StatusOK {
		t.Fatalf("own package with a folder: %d", c)
	}
	missing := domain.NewID(domain.PrefixSkillPackage)
	for _, src := range []string{"pkg:" + missing, "pkg:not-an-id", "pkg:" + id + "#other=1", "pkg:" + id + "#path=a b", "pkg:" + id + "#path="} {
		if c := queue(src); c != http.StatusBadRequest {
			t.Fatalf("%q: %d", src, c)
		}
	}
}
