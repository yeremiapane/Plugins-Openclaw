package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
)

type denyGuard struct{}

func (denyGuard) VerifyLiveGuard(context.Context, string, string, enrollment.GuardBinding) bool {
	return false
}

type adminHarness struct {
	t     *testing.T
	store *inmem.Store
	h     *apiHarness
	mux   http.Handler
}

func newAdminHarness(t *testing.T, scopes auth.ScopeSet) *adminHarness {
	t.Helper()
	h := newAPIHarness(t)
	authr, err := auth.NewAuthenticator(testOwnerID, tokenHashHex(testOwnerToken), scopes)
	if err != nil {
		t.Fatal(err)
	}
	store := inmem.New()
	deps := Deps{
		Auth: authr, Guard: denyGuard{}, Enrollment: h.enroll, Conversation: h.conv,
		Peers: h.peers, Pairings: h.pairings, MaxRequestBytes: 2048,
	}
	mux, err := NewAdminRouter(deps, AdminDeps{
		Invites: store, Conversations: store, Deliveries: store, Audit: store,
		Detail: store, AuditWrite: store,
		ConfigView: func() map[string]any { return map[string]any{"ok": true} },
	})
	if err != nil {
		t.Fatal(err)
	}
	return &adminHarness{t: t, store: store, h: h, mux: mux}
}

func (a *adminHarness) get(path, bearer string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", path, nil)
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	w := httptest.NewRecorder()
	a.mux.ServeHTTP(w, r)
	return w
}

func TestAdminRoutesRequireAuthAndScope(t *testing.T) {
	a := newAdminHarness(t, auth.NewScopeSet(auth.ScopePeerList)) // no read scopes
	for _, p := range []string{"/v1/invites", "/v1/conversations", "/v1/deliveries", "/v1/audit-events", "/v1/admin/config"} {
		if c := a.get(p, "").Code; c != 401 {
			t.Errorf("%s without token = %d, want 401", p, c)
		}
		if c := a.get(p, testOwnerToken).Code; c != 403 {
			t.Errorf("%s without scope = %d, want 403", p, c)
		}
	}
}

func TestAdminRoutesAbsentFromPublicRouter(t *testing.T) {
	h := newAPIHarness(t)
	for _, p := range []string{"/v1/invites", "/v1/conversations", "/v1/deliveries", "/v1/audit-events", "/v1/admin/config", "/v1/peers/peer_1"} {
		if c := h.do("GET", p, testOwnerToken, nil).Code; c != 404 && c != 405 {
			t.Errorf("public router served %s with %d", p, c)
		}
	}
}

func TestDisableOwnerRoutesRemovesOwnerSurface(t *testing.T) {
	h := newAPIHarness(t)
	authr, _ := auth.NewAuthenticator(testOwnerID, tokenHashHex(testOwnerToken), auth.AllOwnerScopes())
	mux, err := NewRouter(Deps{
		Auth: authr, Guard: denyGuard{}, Enrollment: h.enroll, Conversation: h.conv,
		Peers: h.peers, Pairings: h.pairings, DisableOwnerRoutes: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ m, p string }{
		{"GET", "/v1/peers"}, {"POST", "/v1/invites"}, {"GET", "/v1/pairings"}, {"POST", "/v1/conversations"},
	} {
		r := httptest.NewRequest(c.m, c.p, nil)
		r.Header.Set("Authorization", "Bearer "+testOwnerToken)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != 404 && w.Code != 405 {
			t.Errorf("%s %s = %d with owner routes disabled", c.m, c.p, w.Code)
		}
	}
	r := httptest.NewRequest("GET", "/healthz", nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Errorf("healthz = %d", w.Code)
	}
}

func TestAdminInvitesNeverLeakHashes(t *testing.T) {
	a := newAdminHarness(t, auth.AllOwnerScopes())
	_, _ = a.store.MintInvite(context.Background(), domain.Invite{
		ID: "inv_a", OwnerID: testOwnerID, Label: "x", Scope: "pair.readonly",
		TokenHash: []byte("SECRETHASH"), NonceHash: []byte("SECRETNONCE"),
		ExpiresAt: time.Now().Add(time.Hour), CreatedAt: time.Now(),
	})
	w := a.get("/v1/invites", testOwnerToken)
	if w.Code != 200 {
		t.Fatalf("code %d body %s", w.Code, w.Body)
	}
	body := w.Body.String()
	if !strings.Contains(body, "inv_a") || strings.Contains(strings.ToLower(body), "hash") || strings.Contains(body, "SECRET") {
		t.Fatalf("bad body: %s", body)
	}
}

func TestAdminPaginationAndValidation(t *testing.T) {
	a := newAdminHarness(t, auth.AllOwnerScopes())
	base := time.Now().UTC().Add(-time.Hour)
	for i, id := range []string{"c1", "c2", "c3"} {
		_, _ = a.store.CreateConversation(context.Background(), domain.Conversation{
			ID: id, OwnerID: testOwnerID, PeerID: "peer_1", RemoteContextID: id,
			Status: domain.ConversationActive, CreatedAt: base.Add(time.Duration(i) * time.Minute), LastActivityAt: base,
		})
	}
	var first conversationsResponse
	w := a.get("/v1/conversations?limit=2", testOwnerToken)
	_ = json.Unmarshal(w.Body.Bytes(), &first)
	if len(first.Conversations) != 2 || first.NextCursor == "" || first.Conversations[0].ID != "c3" {
		t.Fatalf("page1: %s", w.Body)
	}
	var second conversationsResponse
	w = a.get("/v1/conversations?limit=2&cursor="+first.NextCursor, testOwnerToken)
	_ = json.Unmarshal(w.Body.Bytes(), &second)
	if len(second.Conversations) != 1 || second.Conversations[0].ID != "c1" || second.NextCursor != "" {
		t.Fatalf("page2: %s", w.Body)
	}

	for _, bad := range []string{
		"/v1/conversations?limit=0", "/v1/conversations?limit=9999", "/v1/conversations?limit=abc",
		"/v1/conversations?cursor=%%%", "/v1/conversations?status=bogus", "/v1/conversations?peer_id=bad%20id",
		"/v1/deliveries?state=bogus", "/v1/deliveries?quarantined=maybe",
		"/v1/audit-events?since=yesterday", "/v1/audit-events?action=a%20b",
	} {
		if c := a.get(bad, testOwnerToken).Code; c != 400 {
			t.Errorf("%s = %d, want 400", bad, c)
		}
	}
}

func TestAdminPeerDetailNoExistenceOracle(t *testing.T) {
	a := newAdminHarness(t, auth.AllOwnerScopes())
	if c := a.get("/v1/peers/peer_1", testOwnerToken).Code; c != 200 {
		t.Fatalf("own peer = %d", c)
	}
	other := a.get("/v1/peers/peer_other", testOwnerToken)
	missing := a.get("/v1/peers/peer_nope", testOwnerToken)
	if other.Code != 404 || missing.Code != 404 || other.Body.String() != missing.Body.String() {
		t.Fatalf("other=%d missing=%d (must be identical 404s)", other.Code, missing.Code)
	}
}

func TestAdminConfigEndpoint(t *testing.T) {
	a := newAdminHarness(t, auth.AllOwnerScopes())
	w := a.get("/v1/admin/config", testOwnerToken)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"ok":true`) {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}

func TestNewAdminRouterRequiresAllDeps(t *testing.T) {
	h := newAPIHarness(t)
	authr, _ := auth.NewAuthenticator(testOwnerID, tokenHashHex(testOwnerToken), auth.AllOwnerScopes())
	_, err := NewAdminRouter(Deps{Auth: authr, Guard: denyGuard{}, Enrollment: h.enroll, Conversation: h.conv, Peers: h.peers, Pairings: h.pairings}, AdminDeps{})
	if err == nil {
		t.Fatal("expected error for empty AdminDeps")
	}
}

func TestAdminConversationDetailMetadataAndAuditedContent(t *testing.T) {
	a := newAdminHarness(t, auth.AllOwnerScopes())
	ctx := context.Background()
	now := time.Now().UTC()
	if _, err := a.store.Conversations().CreateConversation(ctx, domain.Conversation{
		ID: "conv_1", OwnerID: testOwnerID, PeerID: "peer_1", TopicKey: "t", RemoteContextID: "rc",
		Status: domain.ConversationActive, ExpiresAt: now.Add(time.Hour), LastActivityAt: now, CreatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.store.Turns().CreateTurn(ctx, domain.Turn{ID: "turn_1", ConversationID: "conv_1", InitiatedByOwner: true, Status: domain.TurnActive, CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	for i, k := range []string{"QUESTION", "ANSWER"} {
		if _, _, err := a.store.Messages().InsertMessageIdempotent(ctx, domain.Message{
			ID: "msg_" + k, ConversationID: "conv_1", TurnID: "turn_1", Kind: k,
			BodyJSON: []byte(`{"text":"secret-` + k + `"}`), IdempotencyKey: k, CreatedAt: now.Add(time.Duration(i) * time.Second),
		}); err != nil {
			t.Fatal(err)
		}
	}

	w := a.get("/v1/conversations/conv_1", testOwnerToken)
	if w.Code != 200 || strings.Contains(w.Body.String(), "secret-") {
		t.Fatalf("metadata view = %d, content leaked or failed: %s", w.Code, w.Body)
	}
	if !strings.Contains(w.Body.String(), `"from":"owner"`) || !strings.Contains(w.Body.String(), `"from":"peer"`) {
		t.Fatalf("senders missing: %s", w.Body)
	}
	if ev, _ := a.store.Audit().List(ctx, domain.AuditFilter{Action: "conversation.content_read"}); len(ev) != 0 {
		t.Fatal("a metadata read must not write a content audit")
	}

	w = a.get("/v1/conversations/conv_1?content=1", testOwnerToken)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "secret-QUESTION") || !strings.Contains(w.Body.String(), "secret-ANSWER") {
		t.Fatalf("content view = %d %s", w.Code, w.Body)
	}
	if ev, _ := a.store.Audit().List(ctx, domain.AuditFilter{Action: "conversation.content_read"}); len(ev) != 1 {
		t.Fatalf("content read audit events = %d, want 1", len(ev))
	}
	if c := a.get("/v1/conversations/conv_missing", testOwnerToken).Code; c != 404 {
		t.Fatalf("missing conversation = %d, want 404", c)
	}
}
