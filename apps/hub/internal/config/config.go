// Package config loads and validates Hub environment settings.
package config

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/caarlos0/env/v11"
	"github.com/joho/godotenv"

	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// Kept local to avoid config depending on the enrollment business package.
const minGrantSecretLen = 32

func getenvFile() string { return os.Getenv("ENV_FILE") }

// Config holds every runtime tunable for the Hub.
type Config struct {
	// BindAddr is the HTTP listen address.
	BindAddr string `env:"HUB_BIND_ADDR" envDefault:"0.0.0.0:8080"`
	// PublicURL is the external origin used for invite and WSS URLs.
	PublicURL string `env:"HUB_PUBLIC_URL" envDefault:"http://localhost:8080"`

	// DatabaseURL is the PostgreSQL DSN. Empty => degraded/health-only mode.
	DatabaseURL string `env:"DATABASE_URL" envDefault:""`

	// LogLevel is debug, info, warn, or error.
	LogLevel string `env:"HUB_LOG_LEVEL" envDefault:"info"`
	// LogFormat is json|text.
	LogFormat string `env:"HUB_LOG_FORMAT" envDefault:"json"`

	// InviteTTL bounds invite redemption.
	InviteTTL time.Duration `env:"HUB_INVITE_TTL" envDefault:"10m"`
	// PairingTTL bounds pending pairings.
	PairingTTL time.Duration `env:"HUB_PAIRING_TTL" envDefault:"30m"`
	// EnrollChallengeTTL bounds peer connection challenges.
	EnrollChallengeTTL time.Duration `env:"HUB_ENROLL_CHALLENGE_TTL" envDefault:"2m"`
	// EnrollGrantTTL bounds owner intent grants.
	EnrollGrantTTL time.Duration `env:"HUB_ENROLL_GRANT_TTL" envDefault:"2m"`

	// ConversationIdleTTL closes idle conversations.
	ConversationIdleTTL time.Duration `env:"HUB_CONVERSATION_IDLE_TTL" envDefault:"24h"`
	// ClarificationTimeout bounds how long a pending clarification may wait.
	ClarificationTimeout time.Duration `env:"HUB_CLARIFICATION_TIMEOUT" envDefault:"1h"`
	// ConversationExpireInterval controls idle cleanup and quota release.
	ConversationExpireInterval time.Duration `env:"HUB_CONVERSATION_EXPIRE_INTERVAL" envDefault:"60s"`
	// TurnTimeout bounds how long an owner-initiated turn may stay ACTIVE with
	// no peer answer before the Hub fails it itself. This is deliberately much
	// shorter than ConversationIdleTTL: a turn whose peer never replies (dead
	// process, crashed mid-dispatch, network partition) must not keep
	// occupying that peer's concurrent-turn quota slot for the full idle
	// window, starving every other question to the same peer in the meantime.
	TurnTimeout time.Duration `env:"HUB_TURN_TIMEOUT" envDefault:"20m"`

	// MaxMessageBytes caps a WSS envelope payload.
	MaxMessageBytes int `env:"HUB_MAX_MESSAGE_BYTES" envDefault:"65536"`
	// MaxMessageBodyBytes caps persisted text and must fit MaxMessageBytes.
	MaxMessageBodyBytes int `env:"HUB_MAX_MESSAGE_BODY_BYTES" envDefault:"16384"`

	// PeerQPS is the sustained per-peer request rate.
	PeerQPS float64 `env:"HUB_PEER_QPS" envDefault:"5"`
	// PeerBurst is the token-bucket burst allowance.
	PeerBurst int `env:"HUB_PEER_BURST" envDefault:"10"`
	// BindingsStrict denies every agent that has no binding, including when the
	// owner has drawn none. Off keeps the legacy "no bindings = open" behaviour.
	BindingsStrict bool `env:"HUB_BINDINGS_STRICT" envDefault:"true"`
	// SkillMaxReadBytes caps a SKILL.md body returned to the dashboard. Writes
	// stay at domain.MaxSkillContent.
	SkillMaxReadBytes int `env:"HUB_SKILL_MAX_READ_BYTES" envDefault:"131072"`
	// SkillPollFallback is how often an executor checks the queue when a wake-up
	// was missed. The dashboard gives up after a minute, so the default stays
	// inside that window. A connected peer is woken at once and does not wait
	// for this timer.
	SkillPollFallback time.Duration `env:"HUB_SKILL_POLL_FALLBACK" envDefault:"15s"`
	// SkillWrite lets executors add, edit, delete and install skills. A machine
	// can still refuse locally (OPENCLAW_SUPERLINK_SKILL_WRITE=0).
	SkillWrite bool `env:"HUB_SKILL_WRITE" envDefault:"true"`
	// PeerMaxConcurrentTurns caps in-flight turns per peer.
	PeerMaxConcurrentTurns int `env:"HUB_PEER_MAX_CONCURRENT_TURNS" envDefault:"3"`
	// PeerDailyRequestCap caps requests per peer per day.
	PeerDailyRequestCap int `env:"HUB_PEER_DAILY_REQUEST_CAP" envDefault:"1000"`

	// DeliveryRetryBaseBackoff is the first retry delay.
	DeliveryRetryBaseBackoff time.Duration `env:"HUB_DELIVERY_RETRY_BASE_BACKOFF" envDefault:"1s"`
	// DeliveryRetryMaxBackoff caps the exponential retry delay.
	DeliveryRetryMaxBackoff time.Duration `env:"HUB_DELIVERY_RETRY_MAX_BACKOFF" envDefault:"5m"`
	// DeliveryMaxAttempts is the attempt count before dead-lettering.
	DeliveryMaxAttempts int `env:"HUB_DELIVERY_MAX_ATTEMPTS" envDefault:"10"`
	// DeliveryAckTimeout bounds ACK wait before durable redelivery.
	DeliveryAckTimeout time.Duration `env:"HUB_DELIVERY_ACK_TIMEOUT" envDefault:"30s"`

	// WSSReadTimeout bounds inbound frame reads.
	WSSReadTimeout time.Duration `env:"HUB_WSS_READ_TIMEOUT" envDefault:"60s"`
	// WSSWriteTimeout bounds a single outbound write.
	WSSWriteTimeout time.Duration `env:"HUB_WSS_WRITE_TIMEOUT" envDefault:"10s"`
	// WSSPingInterval is the keepalive ping cadence.
	WSSPingInterval time.Duration `env:"HUB_WSS_PING_INTERVAL" envDefault:"20s"`
	// WSSHandshakeTimeout bounds the challenge/PoP exchange.
	WSSHandshakeTimeout time.Duration `env:"HUB_WSS_HANDSHAKE_TIMEOUT" envDefault:"10s"`
	// WSSMaxConnections caps registered peers after handshake.
	WSSMaxConnections int `env:"HUB_WSS_MAX_CONNECTIONS" envDefault:"1024"`
	// WSSMaxConnPerIP caps pre-auth sockets per remote IP.
	WSSMaxConnPerIP int `env:"HUB_WSS_MAX_CONN_PER_IP" envDefault:"8"`
	// WSSAcceptQPS is the per-IP upgrade rate, separate from frame rate.
	WSSAcceptQPS float64 `env:"HUB_WSS_ACCEPT_QPS" envDefault:"20"`
	// WSSAcceptBurst is the per-IP upgrade burst allowance.
	WSSAcceptBurst int `env:"HUB_WSS_ACCEPT_BURST" envDefault:"40"`

	// MetricsEnabled toggles Prometheus exposition.
	MetricsEnabled bool `env:"HUB_METRICS_ENABLED" envDefault:"true"`
	// MetricsPath is served on the main listener and must start with "/".
	MetricsPath string `env:"HUB_METRICS_PATH" envDefault:"/metrics"`
	// MetricsToken optionally protects metrics with a constant-time bearer check.
	MetricsToken string `env:"HUB_METRICS_TOKEN" envDefault:""`

	// HTTPReadHeaderTimeout mitigates slowloris.
	HTTPReadHeaderTimeout time.Duration `env:"HUB_HTTP_READ_HEADER_TIMEOUT" envDefault:"5s"`
	// HTTPBodyReadTimeout bounds a complete REST request body after headers.
	HTTPBodyReadTimeout time.Duration `env:"HUB_HTTP_BODY_READ_TIMEOUT" envDefault:"10s"`
	// HTTPIdleTimeout bounds keep-alive connections between requests.
	HTTPIdleTimeout time.Duration `env:"HUB_HTTP_IDLE_TIMEOUT" envDefault:"60s"`
	// HTTPMaxHeaderBytes caps aggregate request headers.
	HTTPMaxHeaderBytes int `env:"HUB_HTTP_MAX_HEADER_BYTES" envDefault:"65536"`
	// HTTPQPS/Burst limit each source; HTTPMaxConcurrent is global.
	HTTPQPS           float64 `env:"HUB_HTTP_QPS" envDefault:"20"`
	HTTPBurst         int     `env:"HUB_HTTP_BURST" envDefault:"40"`
	HTTPMaxConcurrent int     `env:"HUB_HTTP_MAX_CONCURRENT" envDefault:"128"`
	// ShutdownTimeout bounds graceful shutdown.
	ShutdownTimeout time.Duration `env:"HUB_SHUTDOWN_TIMEOUT" envDefault:"15s"`

	// OwnerID is derived from configuration, never request input.
	OwnerID string `env:"HUB_OWNER_ID" envDefault:""`
	// OwnerAPITokenSHA256 stores only the bearer hash for constant-time checks.
	OwnerAPITokenSHA256 string `env:"HUB_OWNER_API_TOKEN_SHA256" envDefault:""`
	// OwnerLiveGuardTTL bounds per-action Ed25519 confirmation freshness.
	OwnerLiveGuardTTL time.Duration `env:"HUB_OWNER_LIVE_GUARD_TTL" envDefault:"2m"`
	// OwnerGrantSecret is the server-only HMAC key for owner intent grants.
	OwnerGrantSecret string `env:"HUB_OWNER_GRANT_SECRET" envDefault:""`
	// OwnerPublicKey seeds live-guard verification from raw base64url Ed25519.
	OwnerPublicKey string `env:"HUB_OWNER_PUBLIC_KEY" envDefault:""`
	// DashboardPublicKey is the dashboard BFF's own Ed25519 live-guard key
	// (raw base64url). When set, the admin listener verifies guard proofs against
	// it INSTEAD of the owner key; the public listener is unaffected.
	DashboardPublicKey string `env:"HUB_DASHBOARD_PUBLIC_KEY" envDefault:""`

	// AdminBindAddr is the listen address of the private admin listener. Empty
	// disables it. It must never be the address ngrok (or any other tunnel or
	// public proxy) forwards to: it serves the dashboard/BFF only.
	AdminBindAddr string `env:"HUB_ADMIN_BIND_ADDR" envDefault:""`
	// AdminTLSCertFile/AdminTLSKeyFile enable TLS 1.3 on the admin listener.
	AdminTLSCertFile string `env:"HUB_ADMIN_TLS_CERT_FILE" envDefault:""`
	AdminTLSKeyFile  string `env:"HUB_ADMIN_TLS_KEY_FILE" envDefault:""`
	// AdminTLSClientCAFile, when set, requires and verifies a client
	// certificate signed by this CA (mutual TLS) for every admin connection.
	AdminTLSClientCAFile string `env:"HUB_ADMIN_TLS_CLIENT_CA_FILE" envDefault:""`
	// AdminAllowPlaintext permits serving the admin listener without TLS, and
	// only when it is bound to loopback (development).
	AdminAllowPlaintext bool `env:"HUB_ADMIN_ALLOW_PLAINTEXT" envDefault:"false"`
	// AdminAllowedCIDRs lists the source networks that may reach the admin
	// listener. The default is loopback plus RFC 1918/ULA private ranges.
	AdminAllowedCIDRs []string `env:"HUB_ADMIN_ALLOWED_CIDRS" envSeparator:"," envDefault:"127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7"`
	// PublicOwnerRoutes keeps the existing owner REST/subscribe routes on the
	// public (tunnelled) listener. They stay on by default because the owner
	// plugin currently reaches the Hub through the public URL; set false once
	// the owner talks to the admin listener over a private path.
	PublicOwnerRoutes bool `env:"HUB_PUBLIC_OWNER_ROUTES" envDefault:"true"`
	// MetricsPublic additionally serves metrics on the public listener when the
	// admin listener is enabled. With the admin listener disabled metrics stay
	// on the public listener as before.
	MetricsPublic bool `env:"HUB_METRICS_PUBLIC" envDefault:"false"`

	// AttachmentMaxBytes caps each attachment blob.
	AttachmentMaxBytes int `env:"HUB_ATTACHMENT_MAX_BYTES" envDefault:"26214400"`
	// AttachmentInlineMaxBytes must match the protocol's inline limit.
	AttachmentInlineMaxBytes int `env:"HUB_ATTACHMENT_INLINE_MAX_BYTES" envDefault:"65536"`
	// AttachmentStorageDir is the local blob root.
	AttachmentStorageDir string `env:"HUB_ATTACHMENT_STORAGE_DIR" envDefault:"./data/attachments"`
	// AttachmentTTL controls stored blob retention.
	AttachmentTTL time.Duration `env:"HUB_ATTACHMENT_TTL" envDefault:"72h"`
	// AttachmentExpireInterval controls attachment cleanup cadence.
	AttachmentExpireInterval time.Duration `env:"HUB_ATTACHMENT_EXPIRE_INTERVAL" envDefault:"5m"`
	// PeerAttachmentDailyCap caps uploads per peer and UTC day.
	PeerAttachmentDailyCap int `env:"HUB_PEER_ATTACHMENT_DAILY_CAP" envDefault:"200"`
	// AttachmentRequestTTL bounds abandoned pending uploads.
	AttachmentRequestTTL time.Duration `env:"HUB_ATTACHMENT_REQUEST_TTL" envDefault:"2m"`
}

// DegradedMode reports whether the Hub should run health-only (no DB).
func (c Config) DegradedMode() bool { return strings.TrimSpace(c.DatabaseURL) == "" }

// Load reads .env and environment values, then validates them.
func Load() (Config, error) {
	// Missing .env files are allowed.
	if path := strings.TrimSpace(getenvFile()); path != "" {
		_ = godotenv.Load(path)
	} else {
		_ = godotenv.Load()
	}

	var c Config
	if err := env.Parse(&c); err != nil {
		return Config{}, fmt.Errorf("parse env: %w", err)
	}
	if err := c.Validate(); err != nil {
		return Config{}, err
	}
	return c, nil
}

// Validate enforces required fields and sane ranges (fail-closed).
func (c Config) Validate() error {
	var errs []string

	if strings.TrimSpace(c.BindAddr) == "" {
		errs = append(errs, "HUB_BIND_ADDR must not be empty")
	}
	if strings.TrimSpace(c.PublicURL) == "" {
		errs = append(errs, "HUB_PUBLIC_URL must not be empty")
	} else if u, err := url.Parse(c.PublicURL); err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		errs = append(errs, "HUB_PUBLIC_URL must be an origin URL without credentials, path, query, or fragment")
	} else {
		ip := net.ParseIP(u.Hostname())
		loopback := strings.EqualFold(u.Hostname(), "localhost") || (ip != nil && ip.IsLoopback())
		if u.Scheme != "https" && !(u.Scheme == "http" && loopback) {
			errs = append(errs, "HUB_PUBLIC_URL must use https outside loopback development")
		}
	}
	switch c.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		errs = append(errs, fmt.Sprintf("HUB_LOG_LEVEL %q invalid (debug|info|warn|error)", c.LogLevel))
	}
	switch c.LogFormat {
	case "json", "text":
	default:
		errs = append(errs, fmt.Sprintf("HUB_LOG_FORMAT %q invalid (json|text)", c.LogFormat))
	}
	if c.InviteTTL <= 0 {
		errs = append(errs, "HUB_INVITE_TTL must be > 0")
	}
	if c.ConversationIdleTTL <= 0 {
		errs = append(errs, "HUB_CONVERSATION_IDLE_TTL must be > 0")
	}
	if c.ClarificationTimeout <= 0 {
		errs = append(errs, "HUB_CLARIFICATION_TIMEOUT must be > 0")
	}
	if c.ConversationExpireInterval <= 0 {
		errs = append(errs, "HUB_CONVERSATION_EXPIRE_INTERVAL must be > 0")
	}
	if c.MaxMessageBytes <= 0 {
		errs = append(errs, "HUB_MAX_MESSAGE_BYTES must be > 0")
	}
	if c.MaxMessageBodyBytes <= 0 {
		errs = append(errs, "HUB_MAX_MESSAGE_BODY_BYTES must be > 0")
	}
	if c.MaxMessageBodyBytes > c.MaxMessageBytes {
		errs = append(errs, "HUB_MAX_MESSAGE_BODY_BYTES must be <= HUB_MAX_MESSAGE_BYTES")
	}
	if c.PeerQPS <= 0 {
		errs = append(errs, "HUB_PEER_QPS must be > 0")
	}
	if c.PeerBurst <= 0 {
		errs = append(errs, "HUB_PEER_BURST must be > 0")
	}
	if c.PeerMaxConcurrentTurns <= 0 {
		errs = append(errs, "HUB_PEER_MAX_CONCURRENT_TURNS must be > 0")
	}
	if c.DeliveryRetryBaseBackoff <= 0 {
		errs = append(errs, "HUB_DELIVERY_RETRY_BASE_BACKOFF must be > 0")
	}
	if c.DeliveryRetryMaxBackoff < c.DeliveryRetryBaseBackoff {
		errs = append(errs, "HUB_DELIVERY_RETRY_MAX_BACKOFF must be >= base backoff")
	}
	if c.DeliveryMaxAttempts <= 0 {
		errs = append(errs, "HUB_DELIVERY_MAX_ATTEMPTS must be > 0")
	}
	if c.DeliveryAckTimeout <= 0 {
		errs = append(errs, "HUB_DELIVERY_ACK_TIMEOUT must be > 0")
	}
	if c.EnrollChallengeTTL <= 0 {
		errs = append(errs, "HUB_ENROLL_CHALLENGE_TTL must be > 0")
	}
	if c.EnrollGrantTTL <= 0 {
		errs = append(errs, "HUB_ENROLL_GRANT_TTL must be > 0")
	}
	if c.WSSHandshakeTimeout <= 0 {
		errs = append(errs, "HUB_WSS_HANDSHAKE_TIMEOUT must be > 0")
	}
	if c.WSSMaxConnections <= 0 {
		errs = append(errs, "HUB_WSS_MAX_CONNECTIONS must be > 0")
	}
	if c.WSSMaxConnPerIP <= 0 {
		errs = append(errs, "HUB_WSS_MAX_CONN_PER_IP must be > 0")
	}
	if c.WSSAcceptQPS <= 0 {
		errs = append(errs, "HUB_WSS_ACCEPT_QPS must be > 0")
	}
	if c.WSSAcceptBurst <= 0 {
		errs = append(errs, "HUB_WSS_ACCEPT_BURST must be > 0")
	}
	if c.WSSReadTimeout <= 0 {
		errs = append(errs, "HUB_WSS_READ_TIMEOUT must be > 0")
	}
	if c.WSSWriteTimeout <= 0 {
		errs = append(errs, "HUB_WSS_WRITE_TIMEOUT must be > 0")
	}
	if c.WSSPingInterval <= 0 {
		errs = append(errs, "HUB_WSS_PING_INTERVAL must be > 0")
	}
	if c.PairingTTL <= 0 {
		errs = append(errs, "HUB_PAIRING_TTL must be > 0")
	}
	if c.PeerDailyRequestCap <= 0 {
		errs = append(errs, "HUB_PEER_DAILY_REQUEST_CAP must be > 0")
	}
	if c.MetricsEnabled && !strings.HasPrefix(c.MetricsPath, "/") {
		errs = append(errs, "HUB_METRICS_PATH must start with \"/\" when metrics are enabled")
	}
	if c.HTTPReadHeaderTimeout <= 0 {
		errs = append(errs, "HUB_HTTP_READ_HEADER_TIMEOUT must be > 0")
	}
	if c.HTTPBodyReadTimeout <= 0 {
		errs = append(errs, "HUB_HTTP_BODY_READ_TIMEOUT must be > 0")
	}
	if c.HTTPIdleTimeout <= 0 {
		errs = append(errs, "HUB_HTTP_IDLE_TIMEOUT must be > 0")
	}
	if c.HTTPMaxHeaderBytes <= 0 {
		errs = append(errs, "HUB_HTTP_MAX_HEADER_BYTES must be > 0")
	}
	if c.HTTPQPS <= 0 {
		errs = append(errs, "HUB_HTTP_QPS must be > 0")
	}
	if c.HTTPBurst <= 0 {
		errs = append(errs, "HUB_HTTP_BURST must be > 0")
	}
	if c.HTTPMaxConcurrent <= 0 {
		errs = append(errs, "HUB_HTTP_MAX_CONCURRENT must be > 0")
	}

	// Degraded mode has no owner routes, but guard policy is always valid.
	if c.OwnerLiveGuardTTL <= 0 {
		errs = append(errs, "HUB_OWNER_LIVE_GUARD_TTL must be > 0")
	}
	if !c.DegradedMode() {
		if strings.TrimSpace(c.OwnerID) == "" {
			errs = append(errs, "HUB_OWNER_ID must not be empty outside degraded mode")
		}
		switch h := strings.TrimSpace(c.OwnerAPITokenSHA256); {
		case h == "":
			errs = append(errs, "HUB_OWNER_API_TOKEN_SHA256 must be set outside degraded mode")
		default:
			if b, err := hex.DecodeString(h); err != nil || len(b) != sha256.Size {
				errs = append(errs, "HUB_OWNER_API_TOKEN_SHA256 must be 64 hex chars (SHA-256)")
			}
		}

		// Report secret constraints without echoing the value.
		if len(c.OwnerGrantSecret) < minGrantSecretLen {
			errs = append(errs, fmt.Sprintf("HUB_OWNER_GRANT_SECRET must be at least %d bytes outside degraded mode", minGrantSecretLen))
		}

		switch pk := strings.TrimSpace(c.OwnerPublicKey); {
		case pk == "":
			errs = append(errs, "HUB_OWNER_PUBLIC_KEY must be set outside degraded mode")
		default:
			if b, err := base64.RawURLEncoding.DecodeString(pk); err != nil || len(b) != ed25519.PublicKeySize {
				errs = append(errs, fmt.Sprintf("HUB_OWNER_PUBLIC_KEY must be base64url (raw, unpadded) decoding to %d bytes", ed25519.PublicKeySize))
			}
		}
	}

	if c.AttachmentMaxBytes <= 0 {
		errs = append(errs, "HUB_ATTACHMENT_MAX_BYTES must be > 0")
	}
	if c.AttachmentInlineMaxBytes <= 0 || c.AttachmentInlineMaxBytes > c.AttachmentMaxBytes {
		errs = append(errs, "HUB_ATTACHMENT_INLINE_MAX_BYTES must be > 0 and <= HUB_ATTACHMENT_MAX_BYTES")
	}
	// Reject protocol drift in the inline threshold.
	if c.AttachmentInlineMaxBytes != protocolv1.MaxInlineAttachmentBytes {
		errs = append(errs, fmt.Sprintf(
			"HUB_ATTACHMENT_INLINE_MAX_BYTES (%d) must equal protocol.MaxInlineAttachmentBytes (%d)",
			c.AttachmentInlineMaxBytes, protocolv1.MaxInlineAttachmentBytes))
	}
	if strings.TrimSpace(c.AttachmentStorageDir) == "" {
		errs = append(errs, "HUB_ATTACHMENT_STORAGE_DIR must not be empty")
	}
	if c.AttachmentTTL <= 0 {
		errs = append(errs, "HUB_ATTACHMENT_TTL must be > 0")
	}
	if c.AttachmentExpireInterval <= 0 {
		errs = append(errs, "HUB_ATTACHMENT_EXPIRE_INTERVAL must be > 0")
	}
	if c.PeerAttachmentDailyCap <= 0 {
		errs = append(errs, "HUB_PEER_ATTACHMENT_DAILY_CAP must be > 0")
	}
	if c.AttachmentRequestTTL <= 0 {
		errs = append(errs, "HUB_ATTACHMENT_REQUEST_TTL must be > 0")
	}

	errs = append(errs, c.validateAdmin()...)
	errs = append(errs, c.validateDashboardKey()...)

	if len(errs) > 0 {
		return fmt.Errorf("invalid config: %s", strings.Join(errs, "; "))
	}
	return nil
}

// ErrNoDatabase is returned by callers that require a DB but find none.
var ErrNoDatabase = errors.New("config: DATABASE_URL is not set")
