package config

import (
	"crypto/ed25519"
	"encoding/base64"
	"fmt"
	"net"
	"strings"
	"time"
)

// This file holds the private admin listener's exposure policy and the
// read-only configuration view served to the dashboard.

// AdminEnabled reports whether the private admin listener should run. It never
// runs in degraded mode because it has nothing to administer without a store.
func (c Config) AdminEnabled() bool {
	return strings.TrimSpace(c.AdminBindAddr) != "" && !c.DegradedMode()
}

// AdminTLSEnabled reports whether the admin listener terminates TLS itself.
func (c Config) AdminTLSEnabled() bool {
	return strings.TrimSpace(c.AdminTLSCertFile) != "" && strings.TrimSpace(c.AdminTLSKeyFile) != ""
}

// MetricsOnPublic reports whether metrics are mounted on the public listener.
// With the admin listener disabled they stay public, exactly as before.
func (c Config) MetricsOnPublic() bool {
	return c.MetricsEnabled && (!c.AdminEnabled() || c.MetricsPublic)
}

// MetricsOnAdmin reports whether metrics are mounted on the admin listener.
func (c Config) MetricsOnAdmin() bool { return c.MetricsEnabled && c.AdminEnabled() }

// AdminNets parses AdminAllowedCIDRs. Validate guarantees success.
func (c Config) AdminNets() ([]*net.IPNet, error) {
	nets := make([]*net.IPNet, 0, len(c.AdminAllowedCIDRs))
	for _, raw := range c.AdminAllowedCIDRs {
		_, n, err := net.ParseCIDR(strings.TrimSpace(raw))
		if err != nil {
			return nil, fmt.Errorf("HUB_ADMIN_ALLOWED_CIDRS entry %q is not a CIDR", raw)
		}
		if ones, _ := n.Mask.Size(); ones == 0 {
			return nil, fmt.Errorf("HUB_ADMIN_ALLOWED_CIDRS entry %q allows every address", raw)
		}
		nets = append(nets, n)
	}
	return nets, nil
}

// validateAdmin enforces the admin listener's fail-closed exposure policy.
func (c Config) validateAdmin() []string {
	addr := strings.TrimSpace(c.AdminBindAddr)
	if addr == "" {
		return nil
	}
	var errs []string

	host, port, err := net.SplitHostPort(addr)
	switch {
	case err != nil || port == "":
		errs = append(errs, "HUB_ADMIN_BIND_ADDR must be host:port")
	case addr == strings.TrimSpace(c.BindAddr):
		errs = append(errs, "HUB_ADMIN_BIND_ADDR must differ from HUB_BIND_ADDR (the public, tunnelled listener)")
	}

	certSet := strings.TrimSpace(c.AdminTLSCertFile) != ""
	keySet := strings.TrimSpace(c.AdminTLSKeyFile) != ""
	if certSet != keySet {
		errs = append(errs, "HUB_ADMIN_TLS_CERT_FILE and HUB_ADMIN_TLS_KEY_FILE must be set together")
	}
	tlsOn := certSet && keySet
	if strings.TrimSpace(c.AdminTLSClientCAFile) != "" && !tlsOn {
		errs = append(errs, "HUB_ADMIN_TLS_CLIENT_CA_FILE requires HUB_ADMIN_TLS_CERT_FILE and HUB_ADMIN_TLS_KEY_FILE")
	}
	if !tlsOn && certSet == keySet {
		// Plaintext is a development escape hatch, honoured only on loopback.
		ip := net.ParseIP(host)
		loopback := strings.EqualFold(host, "localhost") || (ip != nil && ip.IsLoopback())
		switch {
		case !c.AdminAllowPlaintext:
			errs = append(errs, "the admin listener requires TLS: set HUB_ADMIN_TLS_CERT_FILE and HUB_ADMIN_TLS_KEY_FILE (or HUB_ADMIN_ALLOW_PLAINTEXT=true on a loopback bind for development)")
		case !loopback:
			errs = append(errs, "HUB_ADMIN_ALLOW_PLAINTEXT is only honoured when HUB_ADMIN_BIND_ADDR is a loopback address")
		}
	}

	// Mutual TLS is not optional: a TLS admin listener always verifies the client certificate, so the
	// owner bearer alone never unlocks it, on loopback or off.
	if tlsOn && strings.TrimSpace(c.AdminTLSClientCAFile) == "" {
		errs = append(errs, "the admin listener requires mutual TLS: set HUB_ADMIN_TLS_CLIENT_CA_FILE")
	}

	// Off-loopback exposure must authenticate the client at the TLS layer: the
	// CIDR guard sees only the NAT/bridge address inside docker, so it is
	// defence in depth, not the primary control.
	if err == nil {
		ip := net.ParseIP(host)
		loopback := strings.EqualFold(host, "localhost") || (ip != nil && ip.IsLoopback())
		if !loopback && strings.TrimSpace(c.AdminTLSClientCAFile) == "" {
			errs = append(errs, "a non-loopback HUB_ADMIN_BIND_ADDR requires mutual TLS: set HUB_ADMIN_TLS_CLIENT_CA_FILE")
		}
	}

	if len(c.AdminAllowedCIDRs) == 0 {
		errs = append(errs, "HUB_ADMIN_ALLOWED_CIDRS must list at least one CIDR")
	} else if _, err := c.AdminNets(); err != nil {
		errs = append(errs, err.Error())
	}
	return errs
}

// AdminView returns the non-secret runtime configuration for the read-only
// admin config endpoint. It is an explicit allowlist, never a reflection over
// Config, so a newly added secret field cannot leak by omission. Secrets are
// reported only as "configured" booleans, and DatabaseURL (which embeds a
// password) is not reported at all.
func (c Config) AdminView() map[string]any {
	d := func(v time.Duration) string { return v.String() }
	return map[string]any{
		"server": map[string]any{
			"publicUrl": c.PublicURL, "bindAddr": c.BindAddr,
			"logLevel": c.LogLevel, "logFormat": c.LogFormat,
			"httpQps": c.HTTPQPS, "httpBurst": c.HTTPBurst, "httpMaxConcurrent": c.HTTPMaxConcurrent,
			"httpReadHeaderTimeout": d(c.HTTPReadHeaderTimeout), "httpBodyReadTimeout": d(c.HTTPBodyReadTimeout),
			"httpIdleTimeout": d(c.HTTPIdleTimeout), "shutdownTimeout": d(c.ShutdownTimeout),
		},
		"exposure": map[string]any{
			"adminEnabled": c.AdminEnabled(), "adminTls": c.AdminTLSEnabled(),
			"adminMutualTls":    strings.TrimSpace(c.AdminTLSClientCAFile) != "",
			"adminAllowedCidrs": c.AdminAllowedCIDRs,
			"publicOwnerRoutes": c.PublicOwnerRoutes,
			"metricsOnPublic":   c.MetricsOnPublic(), "metricsOnAdmin": c.MetricsOnAdmin(),
		},
		"lifecycle": map[string]any{
			"inviteTtl": d(c.InviteTTL), "pairingTtl": d(c.PairingTTL),
			"enrollChallengeTtl": d(c.EnrollChallengeTTL), "enrollGrantTtl": d(c.EnrollGrantTTL),
			"conversationIdleTtl": d(c.ConversationIdleTTL), "clarificationTimeout": d(c.ClarificationTimeout),
			"conversationExpireInterval": d(c.ConversationExpireInterval), "turnTimeout": d(c.TurnTimeout),
		},
		"limits": map[string]any{
			"maxMessageBytes": c.MaxMessageBytes, "maxMessageBodyBytes": c.MaxMessageBodyBytes,
			"peerQps": c.PeerQPS, "peerBurst": c.PeerBurst,
			"peerMaxConcurrentTurns": c.PeerMaxConcurrentTurns, "peerDailyRequestCap": c.PeerDailyRequestCap,
			"peerAttachmentDailyCap": c.PeerAttachmentDailyCap,
		},
		"delivery": map[string]any{
			"retryBaseBackoff": d(c.DeliveryRetryBaseBackoff), "retryMaxBackoff": d(c.DeliveryRetryMaxBackoff),
			"maxAttempts": c.DeliveryMaxAttempts, "ackTimeout": d(c.DeliveryAckTimeout),
		},
		"wss": map[string]any{
			"readTimeout": d(c.WSSReadTimeout), "writeTimeout": d(c.WSSWriteTimeout),
			"pingInterval": d(c.WSSPingInterval), "handshakeTimeout": d(c.WSSHandshakeTimeout),
			"maxConnections": c.WSSMaxConnections, "maxConnPerIp": c.WSSMaxConnPerIP,
			"acceptQps": c.WSSAcceptQPS, "acceptBurst": c.WSSAcceptBurst,
		},
		"skills": map[string]any{
			"maxReadBytes": c.SkillMaxReadBytes, "maxWriteBytes": 16 << 10,
			"pollFallback": d(c.SkillPollFallback),
			"write":        map[bool]string{true: "on", false: "off"}[c.SkillWrite],
		},
		"bindings": map[string]any{"mode": map[bool]string{true: "strict", false: "open"}[c.BindingsStrict]},
		"attachments": map[string]any{
			"maxBytes": c.AttachmentMaxBytes, "inlineMaxBytes": c.AttachmentInlineMaxBytes,
			"ttl": d(c.AttachmentTTL), "expireInterval": d(c.AttachmentExpireInterval),
			"requestTtl": d(c.AttachmentRequestTTL),
		},
		"owner": map[string]any{
			"ownerId":               c.OwnerID,
			"liveGuardTtl":          d(c.OwnerLiveGuardTTL),
			"apiTokenConfigured":    strings.TrimSpace(c.OwnerAPITokenSHA256) != "",
			"grantSecretConfigured": c.OwnerGrantSecret != "",
			"publicKeyConfigured":   strings.TrimSpace(c.OwnerPublicKey) != "",
		},
		"metrics": map[string]any{
			"enabled": c.MetricsEnabled, "path": c.MetricsPath,
			"tokenConfigured": c.MetricsToken != "",
		},
		"database": map[string]any{"configured": !c.DegradedMode()},
	}
}

// DashboardKeyEnabled reports whether dashboard write actions are provisioned.
func (c Config) DashboardKeyEnabled() bool {
	return strings.TrimSpace(c.DashboardPublicKey) != "" && c.AdminEnabled()
}

// validateDashboardKey checks the dashboard's dedicated live-guard key. It is
// a different key from the owner's so that the dashboard can be revoked
// without touching the plugin, and the owner key is never usable on the
// admin listener once this is set.
func (c Config) validateDashboardKey() []string {
	pk := strings.TrimSpace(c.DashboardPublicKey)
	if pk == "" {
		return nil
	}
	var errs []string
	if strings.TrimSpace(c.AdminBindAddr) == "" {
		errs = append(errs, "HUB_DASHBOARD_PUBLIC_KEY requires HUB_ADMIN_BIND_ADDR (dashboard writes exist only on the admin listener)")
	}
	if !c.PublicOwnerRoutes {
		// The admin listener verifies guards against the dashboard key only, so
		// with owner routes off on the public listener the owner key would have
		// no listener left that accepts it.
		errs = append(errs, "HUB_DASHBOARD_PUBLIC_KEY requires HUB_PUBLIC_OWNER_ROUTES=true: the owner key is not accepted on the admin listener once the dashboard key is set")
	}
	if b, err := base64.RawURLEncoding.DecodeString(pk); err != nil || len(b) != ed25519.PublicKeySize {
		errs = append(errs, "HUB_DASHBOARD_PUBLIC_KEY must be base64url (raw, unpadded) decoding to 32 bytes")
	} else if pk == strings.TrimSpace(c.OwnerPublicKey) {
		errs = append(errs, "HUB_DASHBOARD_PUBLIC_KEY must differ from HUB_OWNER_PUBLIC_KEY")
	}
	return errs
}
