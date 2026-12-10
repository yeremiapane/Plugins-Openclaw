package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/admincfg"
	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
)

type allowGuard struct{}

func (allowGuard) VerifyLiveGuard(context.Context, string, string, enrollment.GuardBinding) bool {
	return true
}

type docRepo struct {
	mu  sync.Mutex
	raw []byte
	ok  bool
}

func (d *docRepo) LoadAdminDocument(context.Context) ([]byte, bool, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]byte(nil), d.raw...), d.ok, nil
}

func (d *docRepo) SaveAdminDocument(_ context.Context, document []byte) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.raw = append([]byte(nil), document...)
	d.ok = true
	return nil
}

func panelAnchors() config.Config {
	return config.Config{
		LogLevel: "info", LogFormat: "json",
		InviteTTL: time.Minute, PairingTTL: time.Minute,
		EnrollChallengeTTL: time.Minute, EnrollGrantTTL: time.Minute,
		ConversationIdleTTL: time.Hour, ClarificationTimeout: time.Hour, TurnTimeout: time.Hour,
		MaxMessageBytes: 65536, MaxMessageBodyBytes: 16384,
		PeerQPS: 5, PeerBurst: 10, PeerMaxConcurrentTurns: 1, PeerDailyRequestCap: 1000,
		DeliveryRetryBaseBackoff: time.Second, DeliveryRetryMaxBackoff: time.Minute,
		DeliveryMaxAttempts: 10, DeliveryAckTimeout: 30 * time.Second,
		WSSReadTimeout: time.Minute, WSSWriteTimeout: 10 * time.Second,
		WSSPingInterval: 20 * time.Second, WSSHandshakeTimeout: 10 * time.Second,
		WSSMaxConnections: 1024, WSSMaxConnPerIP: 8, WSSAcceptQPS: 20, WSSAcceptBurst: 40,
		OwnerLiveGuardTTL: 2 * time.Minute,
		OwnerGrantSecret:  "panel-anchor-secret-must-stay-out-of-http",
		PublicURL:         "https://hub.example",
	}
}

type denyAudit struct {
	events []domain.AuditEvent
}

func (d *denyAudit) Append(_ context.Context, e domain.AuditEvent) error {
	d.events = append(d.events, e)
	return nil
}

func settingsMux(t *testing.T, guard LiveGuard, live *config.Slot) (http.Handler, *docRepo) {
	t.Helper()
	return settingsMuxAudit(t, guard, live, nil)
}

func settingsMuxAudit(t *testing.T, guard LiveGuard, live *config.Slot, audit AuditWriter) (http.Handler, *docRepo) {
	t.Helper()
	h := newAPIHarness(t)
	authr, err := auth.NewAuthenticator(testOwnerID, tokenHashHex(testOwnerToken), auth.AllOwnerScopes())
	if err != nil {
		t.Fatal(err)
	}
	anchors := panelAnchors()
	store := inmem.New()
	repo := &docRepo{}
	settings, _, err := admincfg.Open(context.Background(), admincfg.Options{
		Anchors: anchors,
		Slot:    config.NewSlot(anchors),
		Repo:    repo,
		EdgeDir: t.TempDir(),
		Probe:   func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	mux, err := NewAdminRouter(Deps{
		Auth: authr, Guard: guard, Enrollment: h.enroll, Conversation: h.conv,
		Peers: h.peers, Pairings: h.pairings, MaxRequestBytes: 1, Live: live,
	}, AdminDeps{
		Invites: store, Conversations: store, Deliveries: store, Audit: store,
		AuditWrite: audit,
		ConfigView: func() map[string]any { return map[string]any{"ok": true} },
		Settings:   settings,
	})
	if err != nil {
		t.Fatal(err)
	}
	return mux, repo
}

func putAdmin(mux http.Handler, path, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPut, path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", "Bearer "+testOwnerToken)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	return w
}

func policyBody(t *testing.T, ttl, user string) string {
	t.Helper()
	p := admincfg.PolicyFrom(panelAnchors())
	p.OwnerLiveGuardTTL = ttl
	raw, err := json.Marshal(struct {
		admincfg.Policy
		DashboardUser string         `json:"dashboardUser"`
		LiveGuard     map[string]any `json:"liveGuard"`
	}{Policy: p, DashboardUser: user, LiveGuard: map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestAdminPolicyDeniedWithoutALiveGuard(t *testing.T) {
	mux, _ := settingsMux(t, denyGuard{}, config.NewSlot(config.Config{MaxMessageBytes: 1}))
	w := putAdmin(mux, "/v1/admin/policy", policyBody(t, "2m", "admin"))
	if w.Code != http.StatusForbidden {
		t.Fatalf("code %d body %s", w.Code, w.Body)
	}
}

func TestAdminPolicyRejectsAnOutOfRangeValue(t *testing.T) {
	mux, _ := settingsMux(t, allowGuard{}, nil)
	w := putAdmin(mux, "/v1/admin/policy", policyBody(t, "1s", "admin"))
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "ownerLiveGuardTtl") {
		t.Fatalf("code %d body %s", w.Code, w.Body)
	}
	if strings.Contains(w.Body.String(), "panel-anchor-secret") {
		t.Fatal("response included an anchor secret")
	}
}

func TestAdminPolicyRejectsABadDashboardUser(t *testing.T) {
	mux, _ := settingsMux(t, allowGuard{}, nil)
	w := putAdmin(mux, "/v1/admin/policy", policyBody(t, "2m", "NOT A USER"))
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "dashboardUser") {
		t.Fatalf("code %d body %s", w.Code, w.Body)
	}
}

func TestAdminEdgeRejectsABadModeWithoutEchoingTheToken(t *testing.T) {
	mux, _ := settingsMux(t, allowGuard{}, nil)
	const token = "abcdEFGH_1234"
	body := `{"mode":"nope","domain":"","token":"` + token + `","dashboardUser":"admin","liveGuard":{}}`
	w := putAdmin(mux, "/v1/admin/edge", body)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("code %d body %s", w.Code, w.Body)
	}
	if strings.Contains(w.Body.String(), token) {
		t.Fatal("response echoed the token")
	}
}

func TestAdminPolicyRouteIsAbsentWithoutSettings(t *testing.T) {
	a := newAdminHarness(t, auth.AllOwnerScopes())
	w := putAdmin(a.mux, "/v1/admin/policy", `{}`)
	if w.Code != http.StatusNotFound && w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("code %d", w.Code)
	}
}

func TestAdminPolicySavesAValidDocument(t *testing.T) {
	mux, repo := settingsMux(t, allowGuard{}, nil)
	p := admincfg.PolicyFrom(panelAnchors())
	p.LogLevel = "warn"
	raw, err := json.Marshal(struct {
		admincfg.Policy
		DashboardUser string         `json:"dashboardUser"`
		LiveGuard     map[string]any `json:"liveGuard"`
	}{Policy: p, DashboardUser: "admin", LiveGuard: map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	w := putAdmin(mux, "/v1/admin/policy", string(raw))
	if w.Code != http.StatusOK {
		t.Fatalf("code %d body %s", w.Code, w.Body)
	}
	if !strings.Contains(string(repo.raw), `"logLevel":"warn"`) {
		t.Fatalf("document %s", repo.raw)
	}
}

func TestAdminPolicyValidationDoesNotPersist(t *testing.T) {
	mux, repo := settingsMux(t, allowGuard{}, nil)
	before := string(repo.raw)
	w := putAdmin(mux, "/v1/admin/policy", policyBody(t, "1s", "admin"))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("code %d", w.Code)
	}
	if string(repo.raw) != before {
		t.Fatal("rejected policy was stored")
	}
}

func TestAdminPolicyDenialIsAuditedWithoutTheToken(t *testing.T) {
	audit := &denyAudit{}
	mux, _ := settingsMuxAudit(t, denyGuard{}, nil, audit)
	const token = "abcdEFGH_1234"
	w := putAdmin(mux, "/v1/admin/edge", `{"mode":"ngrok","domain":"","token":"`+token+`","dashboardUser":"admin","liveGuard":{}}`)
	if w.Code != http.StatusForbidden {
		t.Fatalf("code %d", w.Code)
	}
	if len(audit.events) != 1 || audit.events[0].Decision != "deny" {
		t.Fatalf("audit %+v", audit.events)
	}
	if strings.Contains(string(audit.events[0].Metadata), token) || !strings.Contains(string(audit.events[0].Metadata), "live-guard") {
		t.Fatalf("metadata %s", audit.events[0].Metadata)
	}
}
