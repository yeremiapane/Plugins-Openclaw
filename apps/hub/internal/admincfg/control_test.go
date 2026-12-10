package admincfg

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
)

type memRepo struct {
	mu  sync.Mutex
	raw []byte
	ok  bool
}

func (m *memRepo) LoadAdminDocument(context.Context) ([]byte, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]byte(nil), m.raw...), m.ok, nil
}

func (m *memRepo) SaveAdminDocument(_ context.Context, document []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.raw = append([]byte(nil), document...)
	m.ok = true
	return nil
}

func TestAdoptedURLSurvivesAPendingChangeAndAPolicySave(t *testing.T) {
	dir := t.TempDir()
	anchors := baseConfig()
	anchors.PublicURL = "https://seed.example.com"
	repo := &memRepo{}
	slot := config.NewSlot(anchors)
	c, eff, err := Open(context.Background(), Options{
		Anchors:    anchors,
		SeedDomain: "reserved.example.com",
		Slot:       slot,
		Repo:       repo,
		EdgeDir:    dir,
		Probe:      func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	if eff.PublicURL != "https://seed.example.com" {
		t.Fatalf("seed url = %s", eff.PublicURL)
	}
	if c.doc.Edge.Domain != "reserved.example.com" || c.doc.Edge.Status != "pending" {
		t.Fatalf("seed edge = %+v", c.doc.Edge)
	}
	body, err := os.ReadFile(filepath.Join(dir, "desired.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "{\"mode\":\"ngrok\",\"domain\":\"reserved.example.com\",\"revision\":0}\n" {
		t.Fatalf("desired = %s", body)
	}

	if err := os.WriteFile(filepath.Join(dir, "status.json"), []byte(`{"ready":true,"publicUrl":"https://reserved.example.com","detail":"ngrok tunnel up","mode":"ngrok","domain":"reserved.example.com","revision":0}`), 0o644); err != nil {
		t.Fatal(err)
	}
	c.sync(context.Background())
	if got := slot.Get().PublicURL; got != "https://reserved.example.com" {
		t.Fatalf("adopted url = %s", got)
	}

	if err := c.UpdateEdge(context.Background(), "admin", "", EdgeInput{Mode: ModeDomain, Domain: "own.example.com"}); err != nil {
		t.Fatal(err)
	}
	if got := slot.Get().PublicURL; got != "https://reserved.example.com" {
		t.Fatalf("url changed before the edge was ready: %s", got)
	}
	p := PolicyFrom(anchors)
	p.PeerQPS = 100000
	if err := c.UpdatePolicy(context.Background(), "admin", "", p); err != nil {
		t.Fatal(err)
	}
	got := slot.Get()
	if got.PublicURL != "https://reserved.example.com" || got.PeerQPS != 100000 {
		t.Fatalf("after policy save url=%s qps=%v", got.PublicURL, got.PeerQPS)
	}
	if got.OwnerGrantSecret != anchors.OwnerGrantSecret {
		t.Fatal("trust anchor was replaced")
	}
}

func TestEdgeFailureKeepsTheAdoptedURL(t *testing.T) {
	dir := t.TempDir()
	anchors := baseConfig()
	anchors.PublicURL = "https://seed.example.com"
	slot := config.NewSlot(anchors)
	c, _, err := Open(context.Background(), Options{
		Anchors: anchors,
		Slot:    slot,
		Repo:    &memRepo{},
		EdgeDir: dir,
		Probe:   func(context.Context, string) bool { return true },
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "status.json"), []byte(`{"ready":true,"publicUrl":"https://adopted.example.com","detail":"up","mode":"ngrok","domain":"","revision":0}`), 0o644); err != nil {
		t.Fatal(err)
	}
	c.sync(context.Background())
	if err := os.WriteFile(filepath.Join(dir, "status.json"), []byte(`{"ready":false,"publicUrl":"","detail":"edge process exited","mode":"ngrok","domain":"","revision":0}`), 0o644); err != nil {
		t.Fatal(err)
	}
	c.sync(context.Background())
	if got := slot.Get().PublicURL; got != "https://adopted.example.com" {
		t.Fatalf("failure dropped the url: %s", got)
	}
	if c.View()["status"] != "failed" {
		t.Fatalf("status = %#v", c.View()["status"])
	}
}

func TestOpenSurvivesEnvironmentOutsidePanelBounds(t *testing.T) {
	anchors := baseConfig()
	anchors.TurnTimeout = 0
	repo := &memRepo{}
	slot := config.NewSlot(anchors)
	_, eff, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: slot, Repo: repo, Probe: func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	if eff.TurnTimeout != 0 {
		t.Fatalf("turn timeout = %s", eff.TurnTimeout)
	}
	if repo.ok {
		t.Fatal("an out-of-bounds environment was saved as a panel document")
	}
}

func TestBrokenPolicyKeepsTheSavedEdge(t *testing.T) {
	dir := t.TempDir()
	anchors := baseConfig()
	anchors.PublicURL = "https://seed.example.com"
	repo := &memRepo{ok: true, raw: []byte(`{"version":1,"policy":{"logLevel":"nope"},"edge":{"mode":"domain","domain":"own.example.com","publicUrl":"https://own.example.com","status":"active","revision":4}}`)}
	slot := config.NewSlot(anchors)
	c, eff, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: slot, Repo: repo, EdgeDir: dir,
		Probe: func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	if c.doc.Edge.Mode != ModeDomain || c.doc.Edge.Domain != "own.example.com" {
		t.Fatalf("edge reset to %+v", c.doc.Edge)
	}
	if eff.PublicURL != "https://own.example.com" {
		t.Fatalf("url = %s", eff.PublicURL)
	}
	body, err := os.ReadFile(filepath.Join(dir, "desired.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(body), `"mode":"ngrok"`) {
		t.Fatalf("desired fell back to ngrok: %s", body)
	}
}

func TestStaleEdgeStatusIsNotAdopted(t *testing.T) {
	dir := t.TempDir()
	anchors := baseConfig()
	anchors.PublicURL = "https://seed.example.com"
	slot := config.NewSlot(anchors)
	c, _, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: slot, Repo: &memRepo{}, EdgeDir: dir,
		Probe: func(context.Context, string) bool { return true },
	})
	if err != nil {
		t.Fatal(err)
	}
	stale := `{"ready":true,"publicUrl":"https://evil.example.com","detail":"up","mode":"ngrok","domain":"","revision":9}`
	if err := os.WriteFile(filepath.Join(dir, "status.json"), []byte(stale), 0o644); err != nil {
		t.Fatal(err)
	}
	c.sync(context.Background())
	if got := slot.Get().PublicURL; got != "https://seed.example.com" {
		t.Fatalf("stale status adopted %s", got)
	}
}

func TestFailedEdgeRollsBackToTheLastProvenDesired(t *testing.T) {
	dir := t.TempDir()
	anchors := baseConfig()
	anchors.PublicURL = "https://old.example.com"
	slot := config.NewSlot(anchors)
	clock := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	c, _, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: slot, Repo: &memRepo{}, EdgeDir: dir,
		Now:   func() time.Time { return clock },
		Probe: func(context.Context, string) bool { return true },
	})
	if err != nil {
		t.Fatal(err)
	}
	ready := `{"ready":true,"publicUrl":"https://old.example.com","detail":"up","mode":"ngrok","domain":"","revision":0}`
	if err := os.WriteFile(filepath.Join(dir, "status.json"), []byte(ready), 0o644); err != nil {
		t.Fatal(err)
	}
	c.sync(context.Background())
	clock = clock.Add(time.Minute)
	if err := c.UpdateEdge(context.Background(), "own_admin", "sari", EdgeInput{Mode: ModeDomain, Domain: "own.example.com"}); err != nil {
		t.Fatal(err)
	}
	failed := `{"ready":false,"publicUrl":"","detail":"certificate or DNS is not ready","mode":"domain","domain":"own.example.com","revision":1}`
	if err := os.WriteFile(filepath.Join(dir, "status.json"), []byte(failed), 0o644); err != nil {
		t.Fatal(err)
	}
	c.sync(context.Background())
	if c.doc.Edge.Mode != ModeNgrok || c.doc.Edge.Domain != "" {
		t.Fatalf("did not roll back: %+v", c.doc.Edge)
	}
	if got := slot.Get().PublicURL; got != "https://old.example.com" {
		t.Fatalf("url = %s", got)
	}
	view := c.View()
	if view["rolledBack"] != true {
		t.Fatalf("view = %+v", view)
	}
	detail, _ := view["detail"].(string)
	if !strings.Contains(detail, "certificate or DNS is not ready") {
		t.Fatalf("detail = %q", detail)
	}
	body, err := os.ReadFile(filepath.Join(dir, "desired.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), `"mode":"ngrok"`) || !strings.Contains(string(body), `"revision":2`) {
		t.Fatalf("desired = %s", body)
	}
}

type auditSpy struct {
	events []domain.AuditEvent
}

func (a *auditSpy) Append(_ context.Context, e domain.AuditEvent) error {
	a.events = append(a.events, e)
	return nil
}

func (a *auditSpy) List(context.Context, domain.AuditFilter) ([]domain.AuditEvent, error) {
	return nil, nil
}

func TestAuditRecordsTheDashboardUserAndTheDiff(t *testing.T) {
	dir := t.TempDir()
	anchors := baseConfig()
	anchors.PublicURL = "https://seed.example.com"
	spy := &auditSpy{}
	c, _, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: config.NewSlot(anchors), Repo: &memRepo{}, EdgeDir: dir, Audit: spy,
		Probe: func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	p := PolicyFrom(anchors)
	p.LogLevel = "warn"
	if err := c.UpdatePolicy(context.Background(), "own_admin", "sari", p); err != nil {
		t.Fatal(err)
	}
	if len(spy.events) != 1 || spy.events[0].ActorID != "sari" {
		t.Fatalf("policy audit %+v", spy.events)
	}
	meta := string(spy.events[0].Metadata)
	if !strings.Contains(meta, `"dashboardUser":"sari"`) || !strings.Contains(meta, `"logLevel":"info"`) || !strings.Contains(meta, `"logLevel":"warn"`) {
		t.Fatalf("policy metadata %s", meta)
	}
	if strings.Contains(meta, anchors.OwnerGrantSecret) {
		t.Fatal("anchor secret was written to the audit")
	}
	const token = "abcdEFGH_1234"
	if err := c.UpdateEdge(context.Background(), "own_admin", "sari", EdgeInput{Mode: ModeNgrok, Domain: "", Token: token}); err != nil {
		t.Fatal(err)
	}
	if len(spy.events) != 2 {
		t.Fatalf("events %d", len(spy.events))
	}
	edge := string(spy.events[1].Metadata)
	if strings.Contains(edge, token) || !strings.Contains(edge, `"dashboardUser":"sari"`) || !strings.Contains(edge, `"tokenReplaced":true`) {
		t.Fatalf("edge metadata %s", edge)
	}
}

type failRepo struct {
	*memRepo
	loadErr error
	saveErr error
}

func (f *failRepo) LoadAdminDocument(ctx context.Context) ([]byte, bool, error) {
	if f.loadErr != nil {
		return nil, false, f.loadErr
	}
	return f.memRepo.LoadAdminDocument(ctx)
}

func (f *failRepo) SaveAdminDocument(ctx context.Context, document []byte) error {
	if f.saveErr != nil {
		return f.saveErr
	}
	return f.memRepo.SaveAdminDocument(ctx, document)
}

func TestOpenReportsARepositoryFailure(t *testing.T) {
	anchors := baseConfig()
	_, _, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: config.NewSlot(anchors),
		Repo: &failRepo{memRepo: &memRepo{}, loadErr: errors.New("db down")},
	})
	if err == nil {
		t.Fatal("load error was ignored")
	}
	_, _, err = Open(context.Background(), Options{
		Anchors: anchors, Slot: config.NewSlot(anchors),
		Repo: &failRepo{memRepo: &memRepo{}, saveErr: errors.New("db down")},
	})
	if err == nil {
		t.Fatal("seed save error was ignored")
	}
}

func TestUpdatePolicyRejectsWithoutSaving(t *testing.T) {
	anchors := baseConfig()
	repo := &memRepo{}
	c, _, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: config.NewSlot(anchors), Repo: repo, Probe: func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	before := append([]byte(nil), repo.raw...)
	p := PolicyFrom(anchors)
	p.LogLevel = "nope"
	if err := c.UpdatePolicy(context.Background(), "own_admin", "sari", p); err == nil {
		t.Fatal("invalid policy saved")
	}
	if string(repo.raw) != string(before) || c.doc.Policy.LogLevel == "nope" {
		t.Fatal("rejected policy changed the document")
	}
}

func TestUpdatePolicyPersistFailureRestoresTheDocument(t *testing.T) {
	anchors := baseConfig()
	repo := &failRepo{memRepo: &memRepo{}}
	c, _, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: config.NewSlot(anchors), Repo: repo, Probe: func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	repo.saveErr = errors.New("db down")
	p := PolicyFrom(anchors)
	p.LogLevel = "warn"
	if err := c.UpdatePolicy(context.Background(), "own_admin", "", p); err == nil {
		t.Fatal("persist failure was ignored")
	}
	if c.doc.Policy.LogLevel != "info" {
		t.Fatalf("policy changed to %s", c.doc.Policy.LogLevel)
	}
}

func TestUpdateEdgeFileFailureRestoresTheDocument(t *testing.T) {
	dir := t.TempDir()
	anchors := baseConfig()
	anchors.PublicURL = "https://seed.example.com"
	c, _, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: config.NewSlot(anchors), Repo: &memRepo{}, EdgeDir: dir,
		Probe: func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir, []byte("not-a-directory"), 0o644); err != nil {
		t.Fatal(err)
	}
	err = c.UpdateEdge(context.Background(), "own_admin", "sari", EdgeInput{Mode: ModeDomain, Domain: "own.example.com"})
	if err == nil {
		t.Fatal("file failure was ignored")
	}
	if c.doc.Edge.Mode != ModeNgrok || c.doc.Edge.Domain != "" {
		t.Fatalf("edge left at %+v", c.doc.Edge)
	}
}

func TestUpdateEdgeKeepsTheNewestRevision(t *testing.T) {
	dir := t.TempDir()
	anchors := baseConfig()
	anchors.PublicURL = "https://seed.example.com"
	c, _, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: config.NewSlot(anchors), Repo: &memRepo{}, EdgeDir: dir,
		Probe: func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_ = c.UpdateEdge(context.Background(), "own_admin", "sari", EdgeInput{Mode: ModeDomain, Domain: "a.example.com"})
	}()
	go func() {
		defer wg.Done()
		_ = c.UpdateEdge(context.Background(), "own_admin", "sari", EdgeInput{Mode: ModeDomain, Domain: "b.example.com"})
	}()
	wg.Wait()
	body, err := os.ReadFile(filepath.Join(dir, "desired.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), c.doc.Edge.Domain) || !strings.Contains(string(body), `"revision":`) {
		t.Fatalf("desired %s doc %+v", body, c.doc.Edge)
	}
	want := `"revision":` + strconv.FormatInt(c.doc.Edge.Revision, 10)
	if !strings.Contains(string(body), want) || !strings.Contains(string(body), `"domain":"`+c.doc.Edge.Domain+`"`) {
		t.Fatalf("desired %s doc revision %d domain %s", body, c.doc.Edge.Revision, c.doc.Edge.Domain)
	}
}

func TestResetReplacesPolicyOnceAndKeepsTheEdge(t *testing.T) {
	dir := t.TempDir()
	anchors := baseConfig()
	anchors.OwnerID = "own_admin"
	anchors.PublicURL = "https://seed.example.com"
	repo := &memRepo{}
	spy := &auditSpy{}
	open := func(reset bool) *Controller {
		t.Helper()
		c, _, err := Open(context.Background(), Options{
			Anchors: anchors, Slot: config.NewSlot(anchors), Repo: repo, EdgeDir: dir, Audit: spy, Reset: reset,
			Probe: func(context.Context, string) bool { return false },
		})
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	first := open(false)
	if err := first.UpdateEdge(context.Background(), "own_admin", "sari", EdgeInput{Mode: ModeDomain, Domain: "own.example.com"}); err != nil {
		t.Fatal(err)
	}
	p := PolicyFrom(anchors)
	p.InviteTTL = "45m"
	if err := first.UpdatePolicy(context.Background(), "own_admin", "sari", p); err != nil {
		t.Fatal(err)
	}
	reset := open(true)
	if reset.doc.Edge.Mode != ModeDomain || reset.doc.Edge.Domain != "own.example.com" {
		t.Fatalf("edge lost: %+v", reset.doc.Edge)
	}
	if reset.slot.Get().InviteTTL != time.Minute {
		t.Fatalf("policy not reset: %s", reset.slot.Get().InviteTTL)
	}
	if len(spy.events) == 0 || spy.events[len(spy.events)-1].Action != "admin.policy.reset" {
		t.Fatalf("audit %+v", spy.events)
	}
	if strings.Contains(string(spy.events[len(spy.events)-1].Metadata), anchors.OwnerGrantSecret) {
		t.Fatal("secret in reset audit")
	}
	p.InviteTTL = "2h"
	if err := reset.UpdatePolicy(context.Background(), "own_admin", "sari", p); err != nil {
		t.Fatal(err)
	}
	again := open(true)
	if again.slot.Get().InviteTTL != 2*time.Hour {
		t.Fatalf("second reset changed policy to %s", again.slot.Get().InviteTTL)
	}
	if again.doc.Edge.Domain != "own.example.com" {
		t.Fatalf("edge changed: %+v", again.doc.Edge)
	}
	_ = open(false)
	third := open(true)
	if third.slot.Get().InviteTTL != time.Minute || third.doc.Edge.Domain != "own.example.com" {
		t.Fatalf("re-armed reset policy %s edge %+v", third.slot.Get().InviteTTL, third.doc.Edge)
	}
	body, err := os.ReadFile(filepath.Join(dir, "desired.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(body), `"mode":"ngrok"`) {
		t.Fatalf("desired returned to ngrok: %s", body)
	}
}

func TestNoteEdgeDownFailsAnActiveEdgeOnlyForItsOwnRevision(t *testing.T) {
	anchors := baseConfig()
	c, _, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: config.NewSlot(anchors), Repo: &memRepo{}, EdgeDir: t.TempDir(),
		Probe: func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	c.mu.Lock()
	c.doc.Edge.Status = "active"
	c.doc.Edge.PublicURL = "https://seed.example.com"
	rev := c.doc.Edge.Revision
	c.mu.Unlock()

	c.noteEdgeDown(context.Background(), StatusFile{Revision: rev + 5, Detail: "other"})
	if c.doc.Edge.Status != "active" {
		t.Fatalf("a report for another revision changed the status: %+v", c.doc.Edge)
	}
	c.noteEdgeDown(context.Background(), StatusFile{Revision: rev, Detail: "caddy exited"})
	if c.doc.Edge.Status != "failed" || c.doc.Edge.Detail != "caddy exited" || c.doc.Edge.Reachable {
		t.Fatalf("edge not marked failed: %+v", c.doc.Edge)
	}
	if c.doc.Edge.PublicURL != "https://seed.example.com" {
		t.Fatal("the adopted URL was dropped")
	}
}

func TestFirstNgrokChangeNeedsAToken(t *testing.T) {
	anchors := baseConfig()
	c, _, err := Open(context.Background(), Options{
		Anchors: anchors, Slot: config.NewSlot(anchors), Repo: &memRepo{}, EdgeDir: t.TempDir(),
		Probe: func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	err = c.UpdateEdge(context.Background(), "own_admin", "sari", EdgeInput{Mode: ModeNgrok})
	var rej *Reject
	if !errors.As(err, &rej) {
		t.Fatalf("err = %v, want a rejection", err)
	}
}
