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
	"syscall"
	"time"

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

	log := logging.New(os.Stdout, logging.Options{Level: cfg.LogLevel, Format: cfg.LogFormat})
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

	return serveFull(rootCtx, cfg, log, pg)
}

// serveDegraded exposes only health probes and optional metrics.
func serveDegraded(rootCtx context.Context, cfg config.Config, log *slog.Logger) error {
	mux := http.NewServeMux()
	mux.Handle("GET /healthz", httpx.Healthz())
	mux.Handle("GET /readyz", httpx.Readyz(nil, readyzTimeout)) // nil store => 503
	if cfg.MetricsEnabled {
		mux.Handle("GET "+cfg.MetricsPath, metrics.Handler(cfg.MetricsToken))
	}

	srv := &http.Server{Addr: cfg.BindAddr, Handler: metrics.InstrumentMux(mux), ReadHeaderTimeout: cfg.HTTPReadHeaderTimeout, IdleTimeout: cfg.HTTPIdleTimeout, MaxHeaderBytes: cfg.HTTPMaxHeaderBytes}
	return serve(rootCtx, cfg, log, srv, nil)
}

// serveFull wires and runs the complete control plane.
func serveFull(rootCtx context.Context, cfg config.Config, log *slog.Logger, store domain.Store) error {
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

	apiMux, err := api.NewRouter(api.Deps{
		Auth:            authr,
		Guard:           guard, // SAME instance as enrollSvc's guard
		Enrollment:      enrollSvc,
		Conversation:    convSvc,
		Peers:           store.Peers(),
		Pairings:        store.Pairings(),
		Pinger:          store,
		ReadyzTimeout:   readyzTimeout,
		MaxRequestBytes: cfg.MaxMessageBytes, // ingress body cap (NOT the 64KiB fallback)
		BodyReadTimeout: cfg.HTTPBodyReadTimeout,

		Attachments:        attachSvc,
		PeerAuth:           peerAuth,
		Conversations:      store.Conversations(),
		AttachmentMaxBytes: cfg.AttachmentMaxBytes,
	})
	if err != nil {
		return err
	}
	if cfg.MetricsEnabled {
		// Metrics use an independent optional token on the existing listener.
		apiMux.Handle("GET "+cfg.MetricsPath, metrics.Handler(cfg.MetricsToken))
	}

	wssHandler, err := router.New(rootCtx, router.Dependencies{
		Registry:      reg,
		Auth:          enrollSvc,
		Conversations: convSvc,
		Deliveries:    deliverySvc,
		Config:        cfg,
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
	apiMux.Handle("GET /v1/conversations/{id}/subscribe", ownerSubHandler)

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

	return serve(rootCtx, cfg, log, srv, reg)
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

// serve stops HTTP admission before draining live WSS connections.
func serve(ctx context.Context, cfg config.Config, log *slog.Logger, srv *http.Server, reg *registry.Registry) error {
	serverErr := make(chan error, 1)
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
	}); err != nil && !errors.Is(err, domain.ErrConflict) {
		return err
	}
	log.Info("owner live-guard key seeded", "owner_id", cfg.OwnerID)
	return nil
}
