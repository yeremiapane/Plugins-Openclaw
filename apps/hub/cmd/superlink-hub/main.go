// Command superlink-hub serves health checks in degraded mode, or the complete
// owner API and peer WSS control plane when DATABASE_URL is configured.
package main

import (
	"context"
	"encoding/base64"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata" // link policies name time zones; a slim image has no zoneinfo

	"github.com/openclaw/superlink/hub/internal/admincfg"
	"github.com/openclaw/superlink/hub/internal/adminguard"
	"github.com/openclaw/superlink/hub/internal/api"
	"github.com/openclaw/superlink/hub/internal/attachment"
	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/blobstore"
	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/conversation"
	"github.com/openclaw/superlink/hub/internal/delivery"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	"github.com/openclaw/superlink/hub/internal/httpx"
	"github.com/openclaw/superlink/hub/internal/logging"
	"github.com/openclaw/superlink/hub/internal/metrics"
	"github.com/openclaw/superlink/hub/internal/notification"
	"github.com/openclaw/superlink/hub/internal/registry"
	"github.com/openclaw/superlink/hub/internal/router"
	"github.com/openclaw/superlink/hub/internal/storage/postgres"
	"github.com/openclaw/superlink/hub/internal/wsslimit"
)

// readyzTimeout bounds readiness probes in both startup modes.
const readyzTimeout = 3 * time.Second

// envFlag reports the break-glass switches. Anything other than the listed
// words leaves the switch off.
func envFlag(key string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func main() {
	if err := run(); err != nil {
		// Configuration errors report constraints, never secret values.
		slog.Error("hub exited with error", "error", err.Error())
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}

	log, logSwap := logging.NewSwap(os.Stdout, logging.Options{Level: cfg.LogLevel, Format: cfg.LogFormat})
	slog.SetDefault(log)

	rootCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if cfg.DegradedMode() {
		log.Warn("DATABASE_URL not set; running in degraded health-only mode (no persistence, no owner API, no WSS, no workers)")
		return serveDegraded(rootCtx, cfg, log)
	}

	pg, err := postgres.Open(rootCtx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer func() { _ = pg.Close() }()

	migCtx, cancel := context.WithTimeout(rootCtx, 30*time.Second)
	if err := postgres.Migrate(migCtx, pg.Pool()); err != nil {
		cancel()
		return err
	}
	cancel()
	log.Info("migrations applied")

	slot := config.NewSlot(cfg)
	desiredDir := strings.TrimSpace(os.Getenv("HUB_EDGE_DESIRED_DIR"))
	if desiredDir == "" {
		desiredDir = strings.TrimSpace(os.Getenv("HUB_EDGE_DIR"))
	}
	ctrl, effective, err := admincfg.Open(rootCtx, admincfg.Options{
		Anchors:    cfg,
		Slot:       slot,
		Repo:       pg,
		EdgeDir:    desiredDir,
		StatusDir:  strings.TrimSpace(os.Getenv("HUB_EDGE_STATUS_DIR")),
		SeedDomain: os.Getenv("NGROK_RESERVED_DOMAIN"),
		SeedToken:  os.Getenv("NGROK_AUTHTOKEN"),
		Reset:      envFlag("HUB_ADMIN_SETTINGS_RESET"),
		Audit:      pg.Audit(),
		Log:        log,
	})
	if err != nil {
		return err
	}
	cfg = effective
	logSwap.Set(cfg.LogLevel, cfg.LogFormat)

	return serveFull(rootCtx, cfg, log, logSwap, pg, slot, ctrl)
}

// serveDegraded exposes only health probes and optional metrics.
func serveDegraded(rootCtx context.Context, cfg config.Config, log *slog.Logger) error {
	mux := http.NewServeMux()
	mux.Handle("GET /healthz", httpx.Healthz())
	mux.Handle("GET /readyz", httpx.Readyz(nil, readyzTimeout)) // nil store => 503
	if cfg.MetricsOnPublic() && cfg.MetricsToken != "" {
		mux.Handle("GET "+cfg.MetricsPath, metrics.Handler(cfg.MetricsToken))
	}

	srv := &http.Server{Addr: cfg.BindAddr, Handler: metrics.InstrumentMux(mux), ReadHeaderTimeout: cfg.HTTPReadHeaderTimeout, IdleTimeout: cfg.HTTPIdleTimeout, MaxHeaderBytes: cfg.HTTPMaxHeaderBytes}
	return serve(rootCtx, cfg, log, srv, nil, nil)
}

// serveFull wires and runs the complete control plane.
func serveFull(rootCtx context.Context, cfg config.Config, log *slog.Logger, logSwap *logging.SwapHandler, store domain.Store, slot *config.Slot, ctrl *admincfg.Controller) error {
	clock := domain.NewRealClock()

	// The registry is the single concurrent-peer authority.
	reg := registry.New(cfg.WSSMaxConnections)
	transport := router.NewTransport(reg)

	deliverySvc, err := delivery.New(delivery.Options{
		Store: store, Transport: transport, Clock: clock, Config: cfg, Logger: log,
	})
	if err != nil {
		return err
	}
	deliverySvc.UseLive(slot)

	keyring := enrollment.NewStoreKeyring(store)
	verifier := enrollment.Ed25519Verifier{}

	// Share one guard and durable nonce store to prevent cross-path replay.
	guard := auth.NewLiveGuard(keyring, verifier, clock, cfg.OwnerLiveGuardTTL, store.GuardNonces())

	enrollSvc, err := enrollment.NewService(store, clock, verifier, guard, keyring,
		[]byte(cfg.OwnerGrantSecret), enrollment.Config{
			InviteTTL:       cfg.InviteTTL,
			PairingTTL:      cfg.PairingTTL,
			ChallengeTTL:    cfg.EnrollChallengeTTL,
			GrantTTL:        cfg.EnrollGrantTTL,
			GrantMaxActions: 1,
		})
	if err != nil {
		return err
	}
	// Apply revocation to active sockets as well as future handshakes.
	enrollSvc.SetConnectionCloser(reg)

	// Owner-side WSS subscribers are notified when conversation state changes.
	convNotifier := notification.NewWaiter()

	// Conversation output and router ACKs share one delivery service.
	convSvc, err := conversation.NewService(store, clock, cfg, conversation.WithDelivery(deliverySvc), conversation.WithNotifier(convNotifier))
	if err != nil {
		return err
	}

	// Blob data is local; metadata and replay nonces remain durable.
	blobs := blobstore.NewLocalDisk(cfg.AttachmentStorageDir)
	enrollSvc.SetBlobCleaner(blobs)
	attachSvc, err := attachment.NewService(store, clock, blobs, cfg)
	if err != nil {
		return err
	}
	peerAuth := auth.NewPeerAuthenticator(store.Peers(), store.GuardNonces(), verifier, clock, cfg.AttachmentRequestTTL, int64(cfg.AttachmentMaxBytes))

	// Bootstrap the owner key before accepting API traffic.
	if err := seedOwnerKey(rootCtx, store, cfg, clock, log); err != nil {
		return err
	}

	authr, err := auth.NewAuthenticator(cfg.OwnerID, cfg.OwnerAPITokenSHA256, auth.AllOwnerScopes())
	if err != nil {
		return err
	}

	apiDeps := api.Deps{
		Auth:            authr,
		Guard:           guard, // SAME instance as enrollSvc's guard
		Enrollment:      enrollSvc,
		Conversation:    convSvc,
		Peers:           store.Peers(),
		Presence:        func(id string) bool { _, ok := reg.Lookup(id); return ok },
		Pairings:        store.Pairings(),
		Pinger:          store,
		ReadyzTimeout:   readyzTimeout,
		MaxRequestBytes: cfg.MaxMessageBytes, // ingress body cap (NOT the 64KiB fallback)
		Live:            slot,
		BodyReadTimeout: cfg.HTTPBodyReadTimeout,

		Attachments:        attachSvc,
		PeerAuth:           peerAuth,
		Conversations:      store.Conversations(),
		AttachmentMaxBytes: cfg.AttachmentMaxBytes,
		AuditLog:           store.Audit(),
		BindingsStrict:     cfg.BindingsStrict,
	}
	if br, ok := any(store).(domain.BindingRepo); ok {
		apiDeps.Bindings = br
	}
	if ar, ok := any(store).(domain.AgentDirRepo); ok {
		apiDeps.Agents = ar
	}
	if lr, ok := any(store).(domain.LinkRepo); ok {
		apiDeps.Links = lr
	}
	if gr, ok := any(store).(domain.GovernanceRepo); ok {
		apiDeps.Governance = gr
	}
	if hr, ok := any(store).(domain.HealthRepo); ok {
		apiDeps.Health = hr
	}
	if sr, ok := any(store).(domain.SkillCommandRepo); ok {
		apiDeps.SkillCommands = sr
		apiDeps.Waker = reg
	}
	if pr, ok := any(store).(domain.SkillPackageRepo); ok {
		apiDeps.SkillPackages = pr
		apiDeps.SkillBlobs = blobs
	}
	// With the admin listener on, owner routes may be withdrawn from the
	// public (tunnelled) listener; they stay on the private one.
	publicDeps := apiDeps
	publicDeps.DisableOwnerRoutes = cfg.AdminEnabled() && !cfg.PublicOwnerRoutes
	apiMux, err := api.NewRouter(publicDeps)
	if err != nil {
		return err
	}
	if cfg.MetricsOnPublic() {
		// The public listener is the one an edge exposes to the internet, so metrics
		// there need their own bearer token. Without one they are not served at all;
		// with the admin listener on they live there (mutual TLS) instead.
		if cfg.MetricsToken == "" {
			log.Warn("metrics are NOT served on the public listener: set HUB_METRICS_TOKEN to serve them there, or enable the admin listener",
				"path", cfg.MetricsPath)
		} else {
			apiMux.Handle("GET "+cfg.MetricsPath, metrics.Handler(cfg.MetricsToken))
		}
	}
	if cfg.AdminEnabled() && cfg.PublicOwnerRoutes {
		if cfg.DashboardKeyEnabled() {
			log.Warn("owner routes stay on the public listener: the owner key is not accepted on the admin listener while the dashboard key is set")
		} else {
			log.Warn("owner routes are still reachable on the public listener; set HUB_PUBLIC_OWNER_ROUTES=false once the owner uses the admin listener")
		}
	}

	wssHandler, err := router.New(rootCtx, router.Dependencies{
		Registry:      reg,
		Auth:          enrollSvc,
		Conversations: convSvc,
		Deliveries:    deliverySvc,
		Config:        cfg,
		Live:          slot,
		Logger:        log,
		Options:       router.Options{HandshakeTimeout: cfg.WSSHandshakeTimeout},
	})
	if err != nil {
		return err
	}

	// Bound pre-auth sockets and upgrade rate per source IP.
	wssLimited := wsslimit.New(wssHandler, wsslimit.Options{
		MaxPerIP:    cfg.WSSMaxConnPerIP,
		AcceptQPS:   cfg.WSSAcceptQPS,
		AcceptBurst: cfg.WSSAcceptBurst,
		Logger:      log,
	})
	// Reclaim idle limiter state; the cadence only affects cleanup latency.
	const wssLimiterCleanupInterval = time.Minute
	go wssLimited.RunJanitor(rootCtx, wssLimiterCleanupInterval)

	// Owner conversation subscribe WSS endpoint (push-based answer delivery).
	ownerSubHandler := api.NewOwnerSubscribeHandler(authr, convSvc, convNotifier, api.OwnerSubscribeConfig{
		WriteTimeout: cfg.WSSWriteTimeout,
		PingInterval: cfg.WSSPingInterval,
		MaxWait:      cfg.TurnTimeout + time.Minute,
	})
	if !publicDeps.DisableOwnerRoutes {
		// The REST semaphore is released at the upgrade, so pre-auth sockets here
		// need their own per-source cap. It is wider than the peer one because a
		// dashboard may follow several conversations at once.
		ownerSubLimited := wsslimit.New(ownerSubHandler, wsslimit.Options{
			MaxPerIP:    ownerSubscribeMaxPerIP(cfg.WSSMaxConnPerIP),
			AcceptQPS:   cfg.WSSAcceptQPS,
			AcceptBurst: cfg.WSSAcceptBurst,
			Logger:      log,
		})
		go ownerSubLimited.RunJanitor(rootCtx, wssLimiterCleanupInterval)
		apiMux.Handle("GET /v1/conversations/{id}/subscribe", ownerSubLimited)
	}

	var adminSrv *http.Server
	var dashGuard *auth.LiveGuard
	if cfg.AdminEnabled() {
		adminDeps := apiDeps
		if cfg.DashboardKeyEnabled() {
			// Dashboard writes are verified against the dashboard's own key, never
			// the owner's, on the same durable nonce store.
			dpub, derr := base64.RawURLEncoding.DecodeString(strings.TrimSpace(cfg.DashboardPublicKey))
			if derr != nil {
				return errors.New("dashboard public key is not valid base64url")
			}
			dkeys := fixedKeyring{owner: cfg.OwnerID, key: dpub}
			dashGuard = auth.NewLiveGuard(dkeys, verifier, clock, cfg.OwnerLiveGuardTTL, store.GuardNonces())
			dguard := actionAllowlistGuard{inner: dashGuard}
			adminDeps.Guard = dguard
			// Pairing approval on the admin listener is verified against the
			// dashboard key too (guard AND approval signature), never the owner key.
			adminEnroll := enrollSvc.WithOwnerAuth(dguard, dkeys)
			adminEnroll.SetConnectionCloser(reg)
			adminDeps.Enrollment = adminEnroll
			log.Info("dashboard live-guard key active on the admin listener")
		}
		adminSrv, err = buildAdminServer(cfg, log, adminDeps, store, ownerSubHandler, func() map[string]any {
			return slot.Get().AdminView()
		}, panelSettings(cfg, ctrl))
		if err != nil {
			return err
		}
	}
	if ctrl != nil {
		ctrl.SetHooks(admincfg.Hooks{Policy: func(c config.Config) {
			if logSwap != nil {
				logSwap.Set(c.LogLevel, c.LogFormat)
			}
			enrollSvc.SetPolicy(enrollment.Config{
				InviteTTL: c.InviteTTL, PairingTTL: c.PairingTTL,
				ChallengeTTL: c.EnrollChallengeTTL, GrantTTL: c.EnrollGrantTTL,
			})
			convSvc.SetPolicy(c.ConversationIdleTTL, c.ClarificationTimeout, c.TurnTimeout, c.MaxMessageBodyBytes, c.PeerQPS, c.PeerBurst, c.PeerMaxConcurrentTurns, c.PeerDailyRequestCap)
			reg.SetMaxConns(c.WSSMaxConnections)
			wssLimited.SetAdmission(c.WSSMaxConnPerIP, c.WSSAcceptQPS, c.WSSAcceptBurst)
			guard.SetTTL(c.OwnerLiveGuardTTL)
			if dashGuard != nil {
				dashGuard.SetTTL(c.OwnerLiveGuardTTL)
			}
		}})
		go ctrl.Watch(rootCtx)
	}

	// Instrument REST before mounting so metrics retain specific route labels.
	root := http.NewServeMux()
	restLimited := api.NewAdmissionLimiter(metrics.InstrumentMux(apiMux), api.AdmissionOptions{
		QPS: cfg.HTTPQPS, Burst: cfg.HTTPBurst, MaxConcurrent: cfg.HTTPMaxConcurrent,
	})
	root.Handle("/", restLimited)
	root.Handle("GET /v1/peer/connect", wssLimited)

	srv := &http.Server{Addr: cfg.BindAddr, Handler: root, ReadHeaderTimeout: cfg.HTTPReadHeaderTimeout, IdleTimeout: cfg.HTTPIdleTimeout, MaxHeaderBytes: cfg.HTTPMaxHeaderBytes}

	// Delivery reclaims stuck rows in its own loop.
	go func() {
		if err := deliverySvc.Run(rootCtx); err != nil && !errors.Is(err, context.Canceled) {
			log.Warn("delivery worker stopped", "error", err)
		}
	}()

	// Expiry also releases each conversation's concurrent-turn quota slot.
	go runConversationExpirySweep(rootCtx, convSvc, cfg.ConversationExpireInterval, log)

	// Reclaim abandoned uploads and expired blobs with their metadata.
	go runAttachmentExpirySweep(rootCtx, attachSvc, cfg.AttachmentExpireInterval, log)
	if apiDeps.Governance != nil {
		go runRetentionSweep(rootCtx, apiDeps.Governance, apiDeps.Health, store.Audit(), apiDeps.SkillCommands, cfg.OwnerID, retentionInterval, log)
	}
	if apiDeps.SkillPackages != nil {
		go runSkillPackageSweep(rootCtx, apiDeps.SkillPackages, blobs, cfg.AttachmentExpireInterval, log)
	}

	return serve(rootCtx, cfg, log, srv, reg, adminSrv)
}

// runConversationExpirySweep retries periodic cleanup until cancellation.
func runConversationExpirySweep(ctx context.Context, conv *conversation.Service, interval time.Duration, log *slog.Logger) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			n, err := conv.ExpireIdle(ctx)
			if err != nil {
				log.Warn("conversation expiry sweep failed", "error", err)
				continue
			}
			if n > 0 {
				log.Info("conversation expiry sweep reclaimed idle conversations", "count", n)
			}
		}
	}
}

// runAttachmentExpirySweep retries periodic cleanup until cancellation.
func runAttachmentExpirySweep(ctx context.Context, att *attachment.Service, interval time.Duration, log *slog.Logger) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			n, err := att.ExpireAttachments(ctx)
			if err != nil {
				log.Warn("attachment expiry sweep failed", "error", err)
				continue
			}
			if n > 0 {
				log.Info("attachment expiry sweep reclaimed expired attachments", "count", n)
			}
		}
	}
}

// runSkillPackageSweep removes uploaded skill archives once they expire.
func runSkillPackageSweep(ctx context.Context, repo domain.SkillPackageRepo, blobs blobstore.Blobstore, interval time.Duration, log *slog.Logger) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if n := api.SweepSkillPackages(ctx, repo, blobs); n > 0 {
				log.Info("skill package sweep removed expired packages", "count", n)
			}
		}
	}
}

// serve stops HTTP admission before draining live WSS connections.
func serve(ctx context.Context, cfg config.Config, log *slog.Logger, srv *http.Server, reg *registry.Registry, admin *http.Server) error {
	serverErr := make(chan error, 2)
	if admin != nil {
		go func() {
			log.Info("admin listening", "addr", admin.Addr, "tls", admin.TLSConfig != nil)
			var err error
			if admin.TLSConfig != nil {
				err = admin.ListenAndServeTLS("", "") // certificates live in TLSConfig
			} else {
				err = admin.ListenAndServe()
			}
			if err != nil && !errors.Is(err, http.ErrServerClosed) {
				serverErr <- err
			}
		}()
	}
	go func() {
		log.Info("hub listening", "addr", cfg.BindAddr, "public_url", cfg.PublicURL, "degraded", reg == nil)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serverErr <- err
			return
		}
		serverErr <- nil
	}()

	select {
	case <-ctx.Done():
		log.Info("shutdown signal received")
	case err := <-serverErr:
		return err
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	defer cancel()
	if admin != nil {
		if err := admin.Shutdown(shutdownCtx); err != nil {
			log.Warn("admin listener shutdown", "error", err)
		}
	}
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return err
	}
	if reg != nil {
		reg.CloseAll("hub shutting down")
	}
	log.Info("hub stopped cleanly")
	return nil
}

// seedOwnerKey idempotently provisions the startup-only live-guard key.
// ownerSubscribeMaxPerIP sizes the owner-subscribe per-source cap: four times the
// peer pre-auth cap, and never under 32.
func ownerSubscribeMaxPerIP(peerCap int) int {
	if n := peerCap * 4; n > 32 {
		return n
	}
	return 32
}

func seedOwnerKey(ctx context.Context, store domain.Store, cfg config.Config, clock domain.Clock, log *slog.Logger) error {
	pub, err := base64.RawURLEncoding.DecodeString(cfg.OwnerPublicKey)
	if err != nil {
		// Config validated this value; any mismatch still fails closed.
		return errors.New("seed owner key: owner public key is not valid base64url")
	}
	fingerprint := enrollment.Fingerprint(pub)

	// The owner row must precede its key because of the foreign key.
	if _, err := store.Owners().GetOwner(ctx, cfg.OwnerID); err != nil {
		if !errors.Is(err, domain.ErrNotFound) {
			return err
		}
		if _, err := store.Owners().CreateOwner(ctx, domain.Owner{
			ID: cfg.OwnerID, Name: cfg.OwnerID, Status: domain.OwnerActive, CreatedAt: clock.Now(),
		}); err != nil && !errors.Is(err, domain.ErrConflict) {
			return err
		}
	}

	// Avoid rotating an unchanged key on restart.
	if active, err := store.Owners().GetActiveOwnerKey(ctx, cfg.OwnerID); err == nil {
		if active.KeyFingerprint == fingerprint {
			return nil
		}
		log.Warn("owner public key changed; seeding new active key and retiring the old one", "owner_id", cfg.OwnerID)
	} else if !errors.Is(err, domain.ErrNotFound) {
		return err
	}

	if _, err := store.Owners().AddOwnerKey(ctx, domain.OwnerKey{
		ID:             domain.NewID(domain.PrefixOwnerKey),
		OwnerID:        cfg.OwnerID,
		PublicKey:      pub,
		KeyFingerprint: fingerprint,
		Active:         true,
		CreatedAt:      clock.Now(),
	}); err != nil {
		if !errors.Is(err, domain.ErrConflict) {
			return err
		}
		// The fingerprint was stored before and then retired. Inserting it again
		// collides, and treating that collision as success would leave the newer
		// key active. Put this fingerprint back in the same transaction.
		if _, err := store.Owners().ActivateOwnerKey(ctx, cfg.OwnerID, fingerprint, clock.Now()); err != nil {
			return err
		}
	}
	active, err := store.Owners().GetActiveOwnerKey(ctx, cfg.OwnerID)
	if err != nil {
		return err
	}
	if active.KeyFingerprint != fingerprint {
		return errors.New("seed owner key: configured public key is not the active key")
	}
	log.Info("owner live-guard key seeded", "owner_id", cfg.OwnerID)
	return nil
}

// panelSettings hides policy and edge writes until the dashboard live-guard
// key is configured. The owner key must not reach those routes.
func panelSettings(cfg config.Config, ctrl *admincfg.Controller) *admincfg.Controller {
	if ctrl == nil || !cfg.DashboardKeyEnabled() {
		return nil
	}
	return ctrl
}

// buildAdminServer assembles the private admin listener: owner routes plus the
// read-only admin routes behind the network guard, optionally over TLS 1.3
// (and mutual TLS). It is never reachable through the public tunnel because it
// binds a different address and the guard refuses relayed requests.
func buildAdminServer(cfg config.Config, log *slog.Logger, deps api.Deps, store domain.Store, ownerSub http.Handler, view func() map[string]any, settings *admincfg.Controller) (*http.Server, error) {
	nets, err := cfg.AdminNets()
	if err != nil {
		return nil, err
	}
	mux, err := api.NewAdminRouter(deps, api.AdminDeps{
		Invites:       store.Invites(),
		Conversations: store.Conversations(),
		Deliveries:    store.Deliveries(),
		Audit:         store.Audit(),
		Detail:        store,
		AuditWrite:    store.Audit(),
		ConfigView:    view,
		Settings:      settings,
	})
	if err != nil {
		return nil, err
	}
	mux.Handle("GET /v1/conversations/{id}/subscribe", ownerSub)
	if cfg.MetricsOnAdmin() {
		mux.Handle("GET "+cfg.MetricsPath, metrics.Handler(cfg.MetricsToken))
	}

	srv := &http.Server{
		Addr:              cfg.AdminBindAddr,
		Handler:           adminguard.Guard(nets, mux),
		ReadHeaderTimeout: cfg.HTTPReadHeaderTimeout,
		IdleTimeout:       cfg.HTTPIdleTimeout,
		MaxHeaderBytes:    cfg.HTTPMaxHeaderBytes,
	}
	if cfg.AdminTLSEnabled() {
		tlsCfg, err := adminguard.TLSConfig(cfg.AdminTLSCertFile, cfg.AdminTLSKeyFile, cfg.AdminTLSClientCAFile)
		if err != nil {
			return nil, err
		}
		srv.TLSConfig = tlsCfg
	} else {
		log.Warn("admin listener is running WITHOUT TLS (loopback development only)")
	}
	return srv, nil
}

// fixedKeyring resolves one owner to one fixed Ed25519 key (the dashboard's).
type fixedKeyring struct {
	owner string
	key   []byte
}

func (k fixedKeyring) OwnerPublicKey(_ context.Context, ownerID string) ([]byte, bool) {
	if ownerID != k.owner || len(k.key) == 0 {
		return nil, false
	}
	return k.key, true
}

// dashboardActions are the only live-guard actions the dashboard key may
// authorise; everything else (messaging, uploads, ...) stays owner-only.
var dashboardActions = map[string]bool{
	"peer.invite": true, "peer.revoke": true, "peer.describe": true, "pairing.reject": true,
	"peer.rename": true, "peer.tag": true, "peer.autostart": true, "pairing.approve": true,
	"invite.revoke": true, "peer.purge": true,
	"admin.policy": true, "admin.edge": true,
	"binding.set": true, "binding.remove": true,
	"skill.manage": true, "health.ack": true,
	"link.set": true, "link.remove": true,
	"link.policy": true, "governance.set": true,
}

type actionAllowlistGuard struct{ inner api.LiveGuard }

func (g actionAllowlistGuard) VerifyLiveGuard(ctx context.Context, ownerID, token string, b enrollment.GuardBinding) bool {
	if !dashboardActions[b.Action] {
		return false
	}
	return g.inner.VerifyLiveGuard(ctx, ownerID, token, b)
}
