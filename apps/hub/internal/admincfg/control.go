package admincfg

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
)

// Repo persists the panel document. The authtoken is not part of the document.
type Repo interface {
	LoadAdminDocument(ctx context.Context) ([]byte, bool, error)
	SaveAdminDocument(ctx context.Context, document []byte) error
}

// document is the durable panel state. Version rejects a file this process
// does not understand instead of applying it.
type document struct {
	Version int    `json:"version"`
	Policy  Policy `json:"policy"`
	Edge    Edge   `json:"edge"`
	// PolicyResetApplied is set when HUB_ADMIN_SETTINGS_RESET has already
	// replaced the policy. A later start with the flag still set keeps panel
	// edits. Clearing the flag re-arms it.
	PolicyResetApplied bool `json:"policyResetApplied,omitempty"`
}

const documentVersion = 1

// rollbackAfter is how long a new edge may stay unproven before the Hub
// writes the last successful desired state again. It is longer than the
// supervisor's own certificate wait.
const rollbackAfter = 200 * time.Second

// probeEvery bounds public health checks so a steady tunnel does not call
// the public URL every poll.
const probeEvery = 15 * time.Minute

// Hooks receive a config after it has been published to the slot. Policy
// updates the in-process limiters. Edge runs when the adopted public URL changes.
type Hooks struct {
	Policy func(config.Config)
	Edge   func(config.Config)
}

// Controller applies panel changes over the environment anchors.
type Controller struct {
	anchors    config.Config
	seedDomain string
	seedToken  string
	slot       *config.Slot
	repo       Repo
	files      Files
	audit      domain.AuditRepo
	log        *slog.Logger
	now        func() time.Time
	probe      func(ctx context.Context, publicURL string) bool

	mu        sync.Mutex
	doc       document
	hook      Hooks
	lastProbe time.Time

	kick chan struct{}
}

// Options configures a Controller. Anchors are the environment config, including
// secrets and listen addresses. Slot receives every adopted snapshot.
type Options struct {
	Anchors config.Config
	// SeedDomain is the reserved name from the environment. It is copied into
	// the document only when no saved document exists.
	SeedDomain string
	// SeedToken is written to the token file only when that file is missing.
	// It is never stored in the document.
	SeedToken string
	// StatusDir is the supervisor-written directory. Empty shares EdgeDir.
	StatusDir string
	// Reset replaces the saved policy from the environment once and keeps the
	// saved edge. Set HUB_ADMIN_SETTINGS_RESET while recovering from a panel
	// lockout, then turn it off and restart so it can be used again.
	Reset   bool
	Slot    *config.Slot
	Repo    Repo
	EdgeDir string
	Audit   domain.AuditRepo
	Log     *slog.Logger
	Now     func() time.Time
	Probe   func(ctx context.Context, publicURL string) bool
}

// Open loads the saved document, or seeds one from the environment anchors when
// none exists. A corrupt document is replaced by the environment seed so the
// process can still start and an admin can save a valid one.
func Open(ctx context.Context, opt Options) (*Controller, config.Config, error) {
	if opt.Repo == nil {
		return nil, opt.Anchors, errors.New("admincfg: repository is required")
	}
	if opt.Slot == nil {
		return nil, opt.Anchors, errors.New("admincfg: slot is required")
	}
	now := opt.Now
	if now == nil {
		now = time.Now
	}
	log := opt.Log
	if log == nil {
		log = slog.Default()
	}
	c := &Controller{
		anchors:    opt.Anchors,
		seedDomain: opt.SeedDomain,
		seedToken:  opt.SeedToken,
		slot:       opt.Slot,
		repo:       opt.Repo,
		files:      Files{Dir: opt.EdgeDir, StatusDir: opt.StatusDir},
		audit:      opt.Audit,
		log:        log,
		now:        now,
		probe:      opt.Probe,
		kick:       make(chan struct{}, 1),
	}
	if c.probe == nil {
		c.probe = defaultProbe
	}
	if opt.Reset {
		return c.applyReset(ctx)
	}
	raw, ok, err := opt.Repo.LoadAdminDocument(ctx)
	if err != nil {
		return nil, opt.Anchors, err
	}
	if !ok {
		return c.finish(ctx, c.seed(), true)
	}
	if err := json.Unmarshal(raw, &c.doc); err != nil || c.doc.Version != documentVersion {
		saved := c.doc.Edge
		log.Warn("admin settings document unusable; seeding policy from the environment")
		doc := c.seed()
		doc.Edge = keepEdge(doc.Edge, saved)
		return c.finish(ctx, doc, true)
	}
	if c.doc.PolicyResetApplied {
		c.doc.PolicyResetApplied = false
		log.Info("admin settings reset re-armed")
		return c.finish(ctx, c.doc, true)
	}
	return c.finish(ctx, c.doc, false)
}

// applyReset replaces the policy from the environment once. The saved edge
// stays. An environment policy outside panel bounds does not consume the
// reset, so a corrected environment can try again. A second start with the
// flag still set keeps whatever the panel saved after the first reset.
func (c *Controller) applyReset(ctx context.Context) (*Controller, config.Config, error) {
	raw, ok, err := c.repo.LoadAdminDocument(ctx)
	if err != nil {
		return nil, c.anchors, err
	}
	var saved document
	if ok {
		if err := json.Unmarshal(raw, &saved); err != nil || saved.Version != documentVersion {
			c.log.Warn("admin settings document unusable during reset; seeding policy and keeping a readable edge")
			saved.Edge = keepEdge(Edge{}, saved.Edge)
			saved.Policy = Policy{}
		}
	}
	if ok && saved.PolicyResetApplied && saved.Version == documentVersion {
		c.log.Warn("HUB_ADMIN_SETTINGS_RESET already applied; panel policy kept")
		return c.finish(ctx, saved, false)
	}
	next := saved
	if !ok || saved.Version != documentVersion {
		next = c.seed()
		next.Edge = keepEdge(next.Edge, saved.Edge)
	}
	before := next.Policy
	next.Policy = PolicyFrom(c.anchors)
	next.Edge = keepEdge(next.Edge, saved.Edge)
	if _, err := effective(c.anchors, next); err != nil {
		c.log.Warn("reset seed is outside panel bounds; saved policy kept", "error", err.Error())
		if !ok || saved.Version != documentVersion {
			return c.finish(ctx, next, false)
		}
		return c.finish(ctx, saved, false)
	}
	next.PolicyResetApplied = true
	oldFields, newFields := changedFields(before, next.Policy)
	ctrl, cfg, err := c.finish(ctx, next, true)
	if err != nil {
		return nil, c.anchors, err
	}
	ctrl.record(ctx, c.anchors.OwnerID, "", "admin.policy.reset", "policy", map[string]any{
		"before": oldFields, "after": newFields, "edgePreserved": true,
	})
	c.log.Warn("HUB_ADMIN_SETTINGS_RESET replaced the saved policy once; the edge was kept")
	return ctrl, cfg, nil
}

// finish validates doc, keeps a usable edge when the policy is not, and
// never fails startup because a panel value is outside the new bounds.
// persistNew is set when doc was just built and should replace the row.
func (c *Controller) finish(ctx context.Context, doc document, persistNew bool) (*Controller, config.Config, error) {
	c.doc = doc
	c.doc.Edge.TokenConfigured = c.files.TokenConfigured()
	c.doc.Edge.PeerNote = PeerNote
	eff, err := c.effective()
	if err != nil {
		saved := c.doc.Edge
		c.log.Warn("panel policy is not usable; keeping its edge and trying the environment policy", "error", err.Error())
		c.doc.Policy = PolicyFrom(c.anchors)
		c.doc.Edge = keepEdge(c.doc.Edge, saved)
		eff, err = c.effective()
		if err != nil {
			c.log.Warn("environment policy is outside panel bounds; hub keeps the environment values", "error", err.Error())
			cfg := c.anchors
			if PublicOrigin(saved.PublicURL) {
				cfg.PublicURL = saved.PublicURL
			}
			c.doc.Edge = saved
			c.doc.Edge.PeerNote = PeerNote
			c.seedTokenFile()
			c.publishDesired()
			c.slot.Store(cfg)
			return c, cfg, nil
		}
		persistNew = true
	}
	if persistNew {
		if err := c.persist(ctx); err != nil {
			return nil, c.anchors, err
		}
	}
	if c.anchors.PublicURL != "" && eff.PublicURL != c.anchors.PublicURL {
		c.log.Info("saved public URL overrides HUB_PUBLIC_URL; change it from the panel", "saved", eff.PublicURL, "env", c.anchors.PublicURL)
	}
	c.seedTokenFile()
	c.publishDesired()
	c.slot.Store(eff)
	return c, eff, nil
}

// keepEdge copies the public-edge fields that must survive a policy repair.
func keepEdge(dst, saved Edge) Edge {
	if saved.Mode != ModeNgrok && saved.Mode != ModeDomain {
		return dst
	}
	dst.Mode = saved.Mode
	dst.Domain = saved.Domain
	dst.PublicURL = saved.PublicURL
	dst.Status = saved.Status
	dst.Detail = saved.Detail
	dst.Reachable = saved.Reachable
	dst.Revision = saved.Revision
	dst.GoodMode = saved.GoodMode
	dst.GoodDomain = saved.GoodDomain
	dst.GoodURL = saved.GoodURL
	dst.PendingSince = saved.PendingSince
	dst.RolledBack = saved.RolledBack
	return dst
}

func (c *Controller) seedTokenFile() {
	tok := strings.TrimSpace(c.seedToken)
	if tok == "" || !c.files.enabled() || c.files.TokenConfigured() {
		return
	}
	if !tokenRe.MatchString(tok) {
		c.log.Warn("ngrok token seed rejected")
		return
	}
	if err := c.files.WriteToken(tok); err != nil {
		c.log.Warn("ngrok token seed failed")
	}
}

func (c *Controller) publishDesired() {
	if !c.files.enabled() {
		return
	}
	if err := c.files.WriteDesired(c.doc.Edge.Mode, c.doc.Edge.Domain, c.doc.Edge.Revision); err != nil {
		c.log.Warn("edge desired state was not published", "error", err.Error())
	}
}

func (c *Controller) seed() document {
	domain := strings.ToLower(strings.TrimSpace(c.seedDomain))
	if domain != "" && !hostnameRe.MatchString(domain) {
		domain = ""
	}
	return document{
		Version: documentVersion,
		Policy:  PolicyFrom(c.anchors),
		Edge: Edge{
			Mode:            ModeNgrok,
			Domain:          domain,
			TokenConfigured: c.files.TokenConfigured(),
			PublicURL:       c.anchors.PublicURL,
			Status:          "pending",
			Detail:          "menunggu tepi",
			PeerNote:        PeerNote,
		},
	}
}

// SetHooks installs the in-process appliers. It may be called once services exist.
func (c *Controller) SetHooks(h Hooks) {
	c.mu.Lock()
	c.hook = h
	c.mu.Unlock()
}

// View is the edge section merged into the admin config response.
func (c *Controller) View() map[string]any {
	c.mu.Lock()
	e := c.doc.Edge
	c.mu.Unlock()
	e.TokenConfigured = c.files.TokenConfigured()
	e.PeerNote = PeerNote
	return map[string]any{
		"mode": e.Mode, "domain": e.Domain, "publicUrl": e.PublicURL,
		"status": e.Status, "detail": e.Detail, "reachable": e.Reachable,
		"rolledBack": e.RolledBack, "tokenConfigured": e.TokenConfigured, "peerNote": e.PeerNote,
	}
}

// UpdatePolicy validates, stores, and applies a full policy document.
// dashboardUser is the person at the panel; actor is the Hub owner id.
func (c *Controller) UpdatePolicy(ctx context.Context, actor, dashboardUser string, p Policy) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	next := c.doc
	next.Policy = p
	eff, err := effective(c.anchors, next)
	if err != nil {
		return err
	}
	before, after := changedFields(c.doc.Policy, p)
	prev := c.doc
	c.doc = next
	c.doc.Edge.PeerNote = PeerNote
	if err := c.persist(ctx); err != nil {
		c.doc = prev
		return err
	}
	c.publish(eff)
	c.record(ctx, actor, dashboardUser, "admin.policy", "policy", map[string]any{"before": before, "after": after})
	return nil
}

// UpdateEdge validates and publishes a new public-edge desired state. The
// database is updated before the volume so a failed save cannot leave the
// supervisor applying a change the document does not contain. The adopted
// public URL changes only after the supervisor reports this revision is up.
func (c *Controller) UpdateEdge(ctx context.Context, actor, dashboardUser string, in EdgeInput) error {
	in, err := ValidateEdge(in)
	if err != nil {
		return err
	}
	if !c.files.enabled() {
		return rejectf("edge directory is not configured")
	}
	if in.Mode == ModeNgrok && in.Token == "" && !c.files.TokenConfigured() {
		return rejectf("ngrok token is required the first time")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	prev := c.doc
	c.doc.Edge.Revision++
	c.doc.Edge.Mode = in.Mode
	c.doc.Edge.Domain = in.Domain
	c.doc.Edge.Status = "pending"
	c.doc.Edge.Detail = "menunggu tepi menerapkan perubahan"
	c.doc.Edge.Reachable = false
	c.doc.Edge.PendingSince = c.now()
	c.doc.Edge.RolledBack = false
	c.doc.Edge.PeerNote = PeerNote
	rev := c.doc.Edge.Revision
	if err := c.persist(ctx); err != nil {
		c.doc = prev
		return err
	}
	restore := func(writeErr error) error {
		c.doc = prev
		if perr := c.persist(ctx); perr != nil {
			c.log.Warn("edge document restore failed", "error", perr.Error())
		}
		return writeErr
	}
	if in.Token != "" {
		if err := c.files.WriteToken(in.Token); err != nil {
			return restore(err)
		}
	}
	if err := c.files.WriteDesired(in.Mode, in.Domain, rev); err != nil {
		return restore(err)
	}
	c.doc.Edge.TokenConfigured = c.files.TokenConfigured()
	c.record(ctx, actor, dashboardUser, "admin.edge", "edge", map[string]any{
		"before":        map[string]any{"mode": prev.Edge.Mode, "domain": prev.Edge.Domain},
		"after":         map[string]any{"mode": in.Mode, "domain": in.Domain},
		"tokenReplaced": in.Token != "",
	})
	c.nudge()
	return nil
}

// Watch polls the supervisor and adopts a public URL only after the edge is up.
func (c *Controller) Watch(ctx context.Context) {
	if !c.files.enabled() {
		return
	}
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	c.sync(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			c.sync(ctx)
		case <-c.kick:
			c.sync(ctx)
		}
	}
}

func (c *Controller) sync(ctx context.Context) {
	st, err := c.files.ReadStatus()
	if err != nil {
		c.log.Warn("edge status unreadable", "error", err.Error())
		c.maybeRollback(ctx)
		return
	}
	c.mu.Lock()
	edge := c.doc.Edge
	c.mu.Unlock()
	if st.Revision != edge.Revision || st.Mode != edge.Mode || st.Domain != edge.Domain {
		c.maybeRollback(ctx)
		return
	}
	if !st.Ready || !urlMatches(edge.Mode, edge.Domain, st.PublicURL) {
		c.noteEdgeDown(ctx, st)
		c.maybeRollback(ctx)
		return
	}
	c.adopt(ctx, st)
}

func (c *Controller) adopt(ctx context.Context, st StatusFile) {
	c.mu.Lock()
	prev := c.doc.Edge
	detail := st.Detail
	// A rollback reason stays visible after the previous edge is serving again.
	if prev.RolledBack && strings.TrimSpace(prev.Detail) != "" {
		detail = prev.Detail
	}
	changed := prev.PublicURL != st.PublicURL || prev.Status != "active"
	due := c.lastProbe.IsZero() || c.now().Sub(c.lastProbe) >= probeEvery
	if !changed && !due && prev.Detail == detail {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()
	reachable := prev.Reachable
	if changed || due {
		reachable = c.probe(ctx, strings.TrimRight(st.PublicURL, "/"))
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if changed || due {
		c.lastProbe = c.now()
	}
	prev = c.doc.Edge
	if prev.RolledBack && strings.TrimSpace(prev.Detail) != "" {
		detail = prev.Detail
	} else {
		detail = st.Detail
	}
	c.doc.Edge.PublicURL = st.PublicURL
	c.doc.Edge.Status = "active"
	c.doc.Edge.Detail = detail
	c.doc.Edge.Reachable = reachable
	c.doc.Edge.GoodMode = c.doc.Edge.Mode
	c.doc.Edge.GoodDomain = c.doc.Edge.Domain
	c.doc.Edge.GoodURL = st.PublicURL
	c.doc.Edge.RolledBack = prev.RolledBack && detail == prev.Detail && strings.TrimSpace(prev.Detail) != ""
	c.doc.Edge.TokenConfigured = c.files.TokenConfigured()
	c.doc.Edge.PeerNote = PeerNote
	if !changed {
		return
	}
	eff, err := c.effective()
	if err != nil {
		c.doc.Edge = prev
		c.log.Warn("edge url rejected", "error", err.Error())
		return
	}
	if err := c.persist(ctx); err != nil {
		c.doc.Edge = prev
		c.log.Warn("edge state save failed", "error", err.Error())
		return
	}
	c.publish(eff)
	c.log.Info("public url adopted", "status", "active", "reachable", reachable)
}

// noteEdgeDown records a supervisor failure for this revision without dropping
// the URL already adopted. A report for another revision is ignored.
func (c *Controller) noteEdgeDown(ctx context.Context, st StatusFile) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if st.Revision != c.doc.Edge.Revision {
		return
	}
	if st.Detail == "" && c.doc.Edge.Status != "active" {
		return
	}
	detail := st.Detail
	if detail == "" {
		detail = "tepi berhenti"
	}
	status := c.doc.Edge.Status
	if status == "active" {
		status = "failed"
	}
	if c.doc.Edge.Status == status && c.doc.Edge.Detail == detail && !c.doc.Edge.Reachable {
		return
	}
	prev := c.doc.Edge
	c.doc.Edge.Status = status
	c.doc.Edge.Detail = detail
	c.doc.Edge.Reachable = false
	c.doc.Edge.PeerNote = PeerNote
	if err := c.persist(ctx); err != nil {
		c.doc.Edge = prev
		c.log.Warn("edge state save failed", "error", err.Error())
	}
}

// maybeRollback restores the last proven desired state when the current
// request has failed or has gone unproven for too long.
func (c *Controller) maybeRollback(ctx context.Context) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.doc.Edge
	if e.RolledBack || e.GoodMode == "" || e.PendingSince.IsZero() {
		return
	}
	if e.Mode == e.GoodMode && e.Domain == e.GoodDomain {
		return
	}
	waited := c.now().Sub(e.PendingSince)
	if !terminalEdge(e.Detail) && waited < rollbackAfter {
		return
	}
	prev := c.doc
	cause := strings.TrimSpace(e.Detail)
	if cause == "" || cause == "menunggu tepi menerapkan perubahan" {
		cause = "waktu tunggu habis"
	}
	c.doc.Edge.Mode = e.GoodMode
	c.doc.Edge.Domain = e.GoodDomain
	c.doc.Edge.PublicURL = e.GoodURL
	c.doc.Edge.Revision++
	c.doc.Edge.Status = "pending"
	c.doc.Edge.Detail = "dikembalikan ke konfigurasi terakhir yang berhasil: " + cause
	c.doc.Edge.Reachable = false
	c.doc.Edge.RolledBack = true
	c.doc.Edge.PendingSince = c.now()
	c.doc.Edge.PeerNote = PeerNote
	rev := c.doc.Edge.Revision
	mode, domain := c.doc.Edge.Mode, c.doc.Edge.Domain
	if err := c.persist(ctx); err != nil {
		c.doc = prev
		c.log.Warn("edge rollback was not saved", "error", err.Error())
		return
	}
	if err := c.files.WriteDesired(mode, domain, rev); err != nil {
		c.log.Warn("edge rollback was not published", "error", err.Error())
	}
	c.log.Info("edge rolled back to the last proven configuration")
}

func terminalEdge(detail string) bool {
	switch detail {
	case "domain is not a DNS name", "ngrok token missing", "certificate or DNS is not ready",
		"ngrok tunnel did not come up", "edge process exited", "desired state is not available",
		"edge file is a symlink":
		return true
	default:
		return false
	}
}

func urlMatches(mode, domain, raw string) bool {
	if !PublicOrigin(raw) {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	if domain == "" {
		return mode == ModeNgrok && u.Scheme == "https"
	}
	return u.Scheme == "https" && strings.EqualFold(u.Hostname(), domain) && u.Port() == ""
}

func (c *Controller) effective() (config.Config, error) {
	return effective(c.anchors, c.doc)
}

func effective(anchors config.Config, doc document) (config.Config, error) {
	cfg, err := ApplyPolicy(anchors, doc.Policy)
	if err != nil {
		return anchors, err
	}
	// PublicURL is the last origin the supervisor proved, including while a
	// newer change is still pending. The env value remains the seed until then.
	if PublicOrigin(doc.Edge.PublicURL) {
		cfg.PublicURL = doc.Edge.PublicURL
	}
	return cfg, nil
}

func (c *Controller) publish(cfg config.Config) {
	c.slot.Store(cfg)
	if c.hook.Policy != nil {
		c.hook.Policy(cfg)
	}
	if c.hook.Edge != nil {
		c.hook.Edge(cfg)
	}
}

func (c *Controller) persist(ctx context.Context) error {
	c.doc.Version = documentVersion
	body, err := json.Marshal(c.doc)
	if err != nil {
		return err
	}
	return c.repo.SaveAdminDocument(ctx, body)
}

func (c *Controller) record(ctx context.Context, actor, dashboardUser, action, target string, meta map[string]any) {
	if c.audit == nil {
		return
	}
	if meta == nil {
		meta = map[string]any{}
	}
	meta["ownerId"] = actor
	if dashboardUser != "" {
		meta["dashboardUser"] = dashboardUser
		actor = dashboardUser
	}
	raw, _ := json.Marshal(meta)
	tgt := target
	err := c.audit.Append(ctx, domain.AuditEvent{
		ID: domain.NewID(domain.PrefixAudit), ActorID: actor, Action: action,
		TargetID: &tgt, Decision: "allow", Metadata: raw, HappenedAt: c.now().UTC(),
	})
	if err != nil {
		c.log.Warn("admin settings audit failed", "action", action)
	}
}

func changedFields(before, after Policy) (map[string]any, map[string]any) {
	b, _ := json.Marshal(before)
	a, _ := json.Marshal(after)
	var bm, am map[string]any
	_ = json.Unmarshal(b, &bm)
	_ = json.Unmarshal(a, &am)
	old, neu := map[string]any{}, map[string]any{}
	for k, v := range am {
		if bm[k] != v {
			old[k] = bm[k]
			neu[k] = v
		}
	}
	return old, neu
}

func (c *Controller) nudge() {
	select {
	case c.kick <- struct{}{}:
	default:
	}
}

func defaultProbe(ctx context.Context, publicURL string) bool {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, publicURL+"/healthz", nil)
	if err != nil {
		return false
	}
	req.Header.Set("Ngrok-Skip-Browser-Warning", "1")
	client := &http.Client{Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
	return resp.StatusCode == http.StatusOK
}
