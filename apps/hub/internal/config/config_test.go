package config

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"os"
	"strings"
	"testing"
	"time"

	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// envKeys lists every env var Config.Load reads, so tests can clear the
// ambient environment deterministically instead of depending on whatever the
// host process happens to have set.
var envKeys = []string{
	"ENV_FILE",
	"HUB_BIND_ADDR", "HUB_PUBLIC_URL", "DATABASE_URL",
	"HUB_LOG_LEVEL", "HUB_LOG_FORMAT",
	"HUB_INVITE_TTL", "HUB_PAIRING_TTL", "HUB_ENROLL_CHALLENGE_TTL", "HUB_ENROLL_GRANT_TTL",
	"HUB_CONVERSATION_IDLE_TTL", "HUB_CLARIFICATION_TIMEOUT", "HUB_CONVERSATION_EXPIRE_INTERVAL", "HUB_TURN_TIMEOUT",
	"HUB_MAX_MESSAGE_BYTES", "HUB_MAX_MESSAGE_BODY_BYTES",
	"HUB_BINDINGS_STRICT", "HUB_PEER_QPS", "HUB_PEER_BURST", "HUB_PEER_MAX_CONCURRENT_TURNS", "HUB_PEER_DAILY_REQUEST_CAP",
	"HUB_DELIVERY_RETRY_BASE_BACKOFF", "HUB_DELIVERY_RETRY_MAX_BACKOFF", "HUB_DELIVERY_MAX_ATTEMPTS", "HUB_DELIVERY_ACK_TIMEOUT",
	"HUB_WSS_READ_TIMEOUT", "HUB_WSS_WRITE_TIMEOUT", "HUB_WSS_PING_INTERVAL", "HUB_WSS_HANDSHAKE_TIMEOUT",
	"HUB_WSS_MAX_CONNECTIONS", "HUB_WSS_MAX_CONN_PER_IP", "HUB_WSS_ACCEPT_QPS", "HUB_WSS_ACCEPT_BURST",
	"HUB_METRICS_ENABLED", "HUB_METRICS_PATH", "HUB_METRICS_TOKEN",
	"HUB_HTTP_READ_HEADER_TIMEOUT", "HUB_HTTP_BODY_READ_TIMEOUT", "HUB_HTTP_IDLE_TIMEOUT", "HUB_HTTP_MAX_HEADER_BYTES",
	"HUB_HTTP_QPS", "HUB_HTTP_BURST", "HUB_HTTP_MAX_CONCURRENT", "HUB_SHUTDOWN_TIMEOUT",
	"HUB_OWNER_ID", "HUB_OWNER_API_TOKEN_SHA256", "HUB_OWNER_LIVE_GUARD_TTL", "HUB_OWNER_GRANT_SECRET", "HUB_OWNER_PUBLIC_KEY",
	"HUB_ATTACHMENT_MAX_BYTES", "HUB_ATTACHMENT_INLINE_MAX_BYTES", "HUB_ATTACHMENT_STORAGE_DIR",
	"HUB_ATTACHMENT_TTL", "HUB_ATTACHMENT_EXPIRE_INTERVAL", "HUB_PEER_ATTACHMENT_DAILY_CAP", "HUB_ATTACHMENT_REQUEST_TTL",
}

// clearEnv unsets every Config env var for the duration of the test, restoring
// whatever the host process had afterwards, so Load() is deterministic.
func clearEnv(t *testing.T) {
	t.Helper()
	for _, k := range envKeys {
		old, had := os.LookupEnv(k)
		if err := os.Unsetenv(k); err != nil {
			t.Fatalf("unsetenv %s: %v", k, err)
		}
		t.Cleanup(func() {
			if had {
				_ = os.Setenv(k, old)
			}
		})
	}
	// Point ENV_FILE at a path that cannot exist so Load() never picks up a
	// stray .env from the working directory.
	t.Setenv("ENV_FILE", os.DevNull+".superlink-config-test-missing")
}

func TestDegradedMode(t *testing.T) {
	if (Config{DatabaseURL: ""}).DegradedMode() != true {
		t.Fatalf("empty DATABASE_URL must be degraded mode")
	}
	if (Config{DatabaseURL: "postgres://x"}).DegradedMode() != false {
		t.Fatalf("non-empty DATABASE_URL must not be degraded mode")
	}
}

func TestLoadDegradedModeAppliesDefaultsAndSkipsOwnerChecks(t *testing.T) {
	clearEnv(t)

	c, err := Load()
	if err != nil {
		t.Fatalf("Load() in degraded mode: %v", err)
	}
	if !c.DegradedMode() {
		t.Fatalf("expected degraded mode with no DATABASE_URL")
	}
	if c.BindAddr != "127.0.0.1:8080" {
		t.Fatalf("BindAddr default = %q", c.BindAddr)
	}
	if c.PublicURL != "http://localhost:8080" {
		t.Fatalf("PublicURL default = %q", c.PublicURL)
	}
	if c.LogLevel != "info" || c.LogFormat != "json" {
		t.Fatalf("log defaults = %q/%q", c.LogLevel, c.LogFormat)
	}
	if c.AttachmentInlineMaxBytes != protocolv1.MaxInlineAttachmentBytes {
		t.Fatalf("AttachmentInlineMaxBytes default %d must equal protocol constant %d",
			c.AttachmentInlineMaxBytes, protocolv1.MaxInlineAttachmentBytes)
	}
	if c.OwnerID != "" || c.OwnerAPITokenSHA256 != "" {
		t.Fatalf("degraded mode must not require owner fields to be set, got OwnerID=%q", c.OwnerID)
	}
	if c.SkillPollFallback != 15*time.Second {
		t.Fatalf("SkillPollFallback default = %s, want 15s", c.SkillPollFallback)
	}
}

func TestLoadNonDegradedRequiresOwnerFields(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://user:pass@localhost:5432/hub")

	_, err := Load()
	if err == nil {
		t.Fatalf("expected Load() to fail without owner fields in non-degraded mode")
	}
	for _, want := range []string{"HUB_OWNER_ID", "HUB_OWNER_API_TOKEN_SHA256", "HUB_OWNER_GRANT_SECRET", "HUB_OWNER_PUBLIC_KEY"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("Load() error missing %q: %v", want, err)
		}
	}
}

func TestLoadNonDegradedWithValidOwnerFieldsSucceeds(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://user:pass@localhost:5432/hub")
	t.Setenv("HUB_PUBLIC_URL", "https://hub.example.com")
	t.Setenv("HUB_OWNER_ID", "own_test")
	t.Setenv("HUB_OWNER_API_TOKEN_SHA256", sha256HexOf("a-raw-owner-token"))
	t.Setenv("HUB_OWNER_GRANT_SECRET", strings.Repeat("s", 32))
	t.Setenv("HUB_OWNER_PUBLIC_KEY", randomEd25519PublicKeyBase64(t))

	c, err := Load()
	if err != nil {
		t.Fatalf("Load() with valid owner fields: %v", err)
	}
	if c.DegradedMode() {
		t.Fatalf("expected non-degraded mode with DATABASE_URL set")
	}
	if c.OwnerID != "own_test" {
		t.Fatalf("OwnerID = %q", c.OwnerID)
	}
}

// baseValidConfig returns a Config that passes Validate() in non-degraded
// mode. Each table test in TestValidate mutates exactly one field away from
// this baseline so a failure is attributable to that one field.
func baseValidConfig(t *testing.T) Config {
	t.Helper()
	return Config{
		BindAddr:                   "0.0.0.0:8080",
		PublicURL:                  "https://hub.example.com",
		DatabaseURL:                "postgres://user:pass@localhost:5432/hub",
		LogLevel:                   "info",
		LogFormat:                  "json",
		InviteTTL:                  10 * time.Minute,
		PairingTTL:                 30 * time.Minute,
		EnrollChallengeTTL:         2 * time.Minute,
		EnrollGrantTTL:             2 * time.Minute,
		ConversationIdleTTL:        24 * time.Hour,
		ClarificationTimeout:       time.Hour,
		ConversationExpireInterval: 60 * time.Second,
		TurnTimeout:                20 * time.Minute,
		MaxMessageBytes:            65536,
		MaxMessageBodyBytes:        16384,
		PeerQPS:                    5,
		PeerBurst:                  10,
		PeerMaxConcurrentTurns:     3,
		PeerDailyRequestCap:        1000,
		DeliveryRetryBaseBackoff:   time.Second,
		DeliveryRetryMaxBackoff:    5 * time.Minute,
		DeliveryMaxAttempts:        10,
		DeliveryAckTimeout:         30 * time.Second,
		WSSReadTimeout:             60 * time.Second,
		WSSWriteTimeout:            10 * time.Second,
		WSSPingInterval:            20 * time.Second,
		WSSHandshakeTimeout:        10 * time.Second,
		WSSMaxConnections:          1024,
		WSSMaxConnPerIP:            8,
		WSSAcceptQPS:               20,
		WSSAcceptBurst:             40,
		MetricsEnabled:             true,
		MetricsPath:                "/metrics",
		HTTPReadHeaderTimeout:      5 * time.Second,
		HTTPBodyReadTimeout:        10 * time.Second,
		HTTPIdleTimeout:            60 * time.Second,
		HTTPMaxHeaderBytes:         65536,
		HTTPQPS:                    20,
		HTTPBurst:                  40,
		HTTPMaxConcurrent:          128,
		OwnerID:                    "own_test",
		OwnerAPITokenSHA256:        sha256HexOf("a-raw-owner-token"),
		OwnerLiveGuardTTL:          2 * time.Minute,
		OwnerGrantSecret:           strings.Repeat("s", 32),
		OwnerPublicKey:             randomEd25519PublicKeyBase64(t),
		AttachmentMaxBytes:         26214400,
		AttachmentInlineMaxBytes:   protocolv1.MaxInlineAttachmentBytes,
		AttachmentStorageDir:       "./data/attachments",
		AttachmentTTL:              72 * time.Hour,
		AttachmentExpireInterval:   5 * time.Minute,
		PeerAttachmentDailyCap:     200,
		AttachmentRequestTTL:       2 * time.Minute,
	}
}

func TestValidateBaselineIsValid(t *testing.T) {
	if err := baseValidConfig(t).Validate(); err != nil {
		t.Fatalf("baseline config must validate cleanly: %v", err)
	}
}

func TestValidate(t *testing.T) {
	cases := []struct {
		name       string
		mutate     func(*Config)
		wantErrSub string
	}{
		{"empty bind addr", func(c *Config) { c.BindAddr = "" }, "HUB_BIND_ADDR"},
		{"empty public url", func(c *Config) { c.PublicURL = "" }, "HUB_PUBLIC_URL"},
		{"public url with credentials", func(c *Config) { c.PublicURL = "https://user:pw@hub.example.com" }, "HUB_PUBLIC_URL"},
		{"public url with path", func(c *Config) { c.PublicURL = "https://hub.example.com/sub" }, "HUB_PUBLIC_URL"},
		{"public url http outside loopback", func(c *Config) { c.PublicURL = "http://hub.example.com" }, "https"},
		{"public url http on localhost is allowed", func(c *Config) { c.PublicURL = "http://localhost:8080" }, ""},
		{"invalid log level", func(c *Config) { c.LogLevel = "verbose" }, "HUB_LOG_LEVEL"},
		{"invalid log format", func(c *Config) { c.LogFormat = "xml" }, "HUB_LOG_FORMAT"},
		{"non-positive invite ttl", func(c *Config) { c.InviteTTL = 0 }, "HUB_INVITE_TTL"},
		{"non-positive conversation idle ttl", func(c *Config) { c.ConversationIdleTTL = 0 }, "HUB_CONVERSATION_IDLE_TTL"},
		{"body bytes exceeds message bytes", func(c *Config) {
			c.MaxMessageBytes = 100
			c.MaxMessageBodyBytes = 200
		}, "HUB_MAX_MESSAGE_BODY_BYTES"},
		{"non-positive peer qps", func(c *Config) { c.PeerQPS = 0 }, "HUB_PEER_QPS"},
		{"retry max below base", func(c *Config) {
			c.DeliveryRetryBaseBackoff = 10 * time.Second
			c.DeliveryRetryMaxBackoff = time.Second
		}, "HUB_DELIVERY_RETRY_MAX_BACKOFF"},
		{"metrics path missing leading slash", func(c *Config) {
			c.MetricsEnabled = true
			c.MetricsPath = "metrics"
		}, "HUB_METRICS_PATH"},
		{"metrics disabled tolerates bad path", func(c *Config) {
			c.MetricsEnabled = false
			c.MetricsPath = "metrics"
		}, ""},
		{"owner id required outside degraded mode", func(c *Config) { c.OwnerID = "" }, "HUB_OWNER_ID"},
		{"owner token hash wrong length", func(c *Config) { c.OwnerAPITokenSHA256 = "deadbeef" }, "HUB_OWNER_API_TOKEN_SHA256"},
		{"owner token hash not hex", func(c *Config) {
			c.OwnerAPITokenSHA256 = strings.Repeat("z", 64)
		}, "HUB_OWNER_API_TOKEN_SHA256"},
		{"owner grant secret too short", func(c *Config) { c.OwnerGrantSecret = "short" }, "HUB_OWNER_GRANT_SECRET"},
		{"owner public key not base64url", func(c *Config) { c.OwnerPublicKey = "not-valid-base64!" }, "HUB_OWNER_PUBLIC_KEY"},
		{"owner public key wrong size", func(c *Config) {
			c.OwnerPublicKey = base64.RawURLEncoding.EncodeToString([]byte("too-short"))
		}, "HUB_OWNER_PUBLIC_KEY"},
		{"degraded mode skips owner field checks", func(c *Config) {
			c.DatabaseURL = ""
			c.OwnerID = ""
			c.OwnerAPITokenSHA256 = ""
			c.OwnerGrantSecret = ""
			c.OwnerPublicKey = ""
		}, ""},
		{"attachment inline exceeds max", func(c *Config) {
			c.AttachmentInlineMaxBytes = c.AttachmentMaxBytes + 1
		}, "HUB_ATTACHMENT_INLINE_MAX_BYTES"},
		{"attachment inline drifts from protocol constant", func(c *Config) {
			c.AttachmentInlineMaxBytes = protocolv1.MaxInlineAttachmentBytes - 1
		}, "HUB_ATTACHMENT_INLINE_MAX_BYTES"},
		{"attachment storage dir empty", func(c *Config) { c.AttachmentStorageDir = "" }, "HUB_ATTACHMENT_STORAGE_DIR"},
		{"peer daily request cap non-positive", func(c *Config) { c.PeerDailyRequestCap = 0 }, "HUB_PEER_DAILY_REQUEST_CAP"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := baseValidConfig(t)
			tc.mutate(&c)
			err := c.Validate()
			if tc.wantErrSub == "" {
				if err != nil {
					t.Fatalf("expected valid config, got error: %v", err)
				}
				return
			}
			if err == nil {
				t.Fatalf("expected an error containing %q, got nil", tc.wantErrSub)
			}
			if !strings.Contains(err.Error(), tc.wantErrSub) {
				t.Fatalf("error %q does not mention %q", err.Error(), tc.wantErrSub)
			}
		})
	}
}

func sha256HexOf(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func randomEd25519PublicKeyBase64(t *testing.T) string {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	return base64.RawURLEncoding.EncodeToString(pub)
}
