// Package admincfg is the admin panel's operational configuration: policy
// knobs the admin may change, and the public-edge desired state. Trust anchors
// (owner secrets, dashboard keys, listen addresses, TLS paths) are never part
// of a panel document. They stay in the environment and are copied through
// unchanged when a policy is applied.
package admincfg

import (
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
)

// Bounds below are mechanical. A value outside them can lock the admin out,
// keep a stolen proof alive for months, or let one map grow without limit.
// They are not product quotas such as a preferred peer QPS.
const (
	maxMessageBytes = 32 << 20
	minMessageBytes = 4096

	minLiveGuard = 30 * time.Second
	maxLiveGuard = 10 * time.Minute
	minChallenge = 30 * time.Second
	maxChallenge = 15 * time.Minute
	minGrant     = 30 * time.Second
	maxGrant     = time.Hour

	// Lifetimes that only hold data on disk (invites, pairings, conversations)
	// or wait for a human (clarification) and never extend a proof window.
	maxLongTTL = 365 * 24 * time.Hour

	// A bearer invite, a waiting clarification and a running turn hold a slot or
	// a credential, so they stay shorter than data-only lifetimes.
	maxBearerTTL = 30 * 24 * time.Hour
)

// Policy is the full set of operational knobs an admin may replace. Durations
// are time.ParseDuration strings ("10m", "1h"). A document always carries
// every field; there is no partial overlay.
type Policy struct {
	LogLevel                 string  `json:"logLevel"`
	LogFormat                string  `json:"logFormat"`
	InviteTTL                string  `json:"inviteTtl"`
	PairingTTL               string  `json:"pairingTtl"`
	EnrollChallengeTTL       string  `json:"enrollChallengeTtl"`
	EnrollGrantTTL           string  `json:"enrollGrantTtl"`
	ConversationIdleTTL      string  `json:"conversationIdleTtl"`
	ClarificationTimeout     string  `json:"clarificationTimeout"`
	TurnTimeout              string  `json:"turnTimeout"`
	MaxMessageBytes          int     `json:"maxMessageBytes"`
	MaxMessageBodyBytes      int     `json:"maxMessageBodyBytes"`
	PeerQPS                  float64 `json:"peerQps"`
	PeerBurst                int     `json:"peerBurst"`
	PeerMaxConcurrentTurns   int     `json:"peerMaxConcurrentTurns"`
	PeerDailyRequestCap      int     `json:"peerDailyRequestCap"`
	DeliveryRetryBaseBackoff string  `json:"deliveryRetryBaseBackoff"`
	DeliveryRetryMaxBackoff  string  `json:"deliveryRetryMaxBackoff"`
	DeliveryMaxAttempts      int     `json:"deliveryMaxAttempts"`
	DeliveryAckTimeout       string  `json:"deliveryAckTimeout"`
	WSSReadTimeout           string  `json:"wssReadTimeout"`
	WSSWriteTimeout          string  `json:"wssWriteTimeout"`
	WSSPingInterval          string  `json:"wssPingInterval"`
	WSSHandshakeTimeout      string  `json:"wssHandshakeTimeout"`
	WSSMaxConnections        int     `json:"wssMaxConnections"`
	WSSMaxConnPerIP          int     `json:"wssMaxConnPerIp"`
	WSSAcceptQPS             float64 `json:"wssAcceptQps"`
	WSSAcceptBurst           int     `json:"wssAcceptBurst"`
	OwnerLiveGuardTTL        string  `json:"ownerLiveGuardTtl"`
	// Empty means "keep the environment value" so documents saved before these
	// fields existed still load.
	SkillMaxReadBytes int    `json:"skillMaxReadBytes"`
	SkillPollFallback string `json:"skillPollFallback"`
	BindingsMode      string `json:"bindingsMode"` // "strict" | "open"
	SkillWrite        string `json:"skillWrite"`   // "on" | "off"
}

// PolicyFrom copies the operational fields of cfg. Secrets and listen
// addresses are not included.
func PolicyFrom(c config.Config) Policy {
	d := func(v time.Duration) string { return v.String() }
	return Policy{
		LogLevel: c.LogLevel, LogFormat: c.LogFormat,
		InviteTTL: d(c.InviteTTL), PairingTTL: d(c.PairingTTL),
		EnrollChallengeTTL: d(c.EnrollChallengeTTL), EnrollGrantTTL: d(c.EnrollGrantTTL),
		ConversationIdleTTL: d(c.ConversationIdleTTL), ClarificationTimeout: d(c.ClarificationTimeout),
		TurnTimeout:     d(c.TurnTimeout),
		MaxMessageBytes: c.MaxMessageBytes, MaxMessageBodyBytes: c.MaxMessageBodyBytes,
		PeerQPS: c.PeerQPS, PeerBurst: c.PeerBurst,
		PeerMaxConcurrentTurns: c.PeerMaxConcurrentTurns, PeerDailyRequestCap: c.PeerDailyRequestCap,
		DeliveryRetryBaseBackoff: d(c.DeliveryRetryBaseBackoff), DeliveryRetryMaxBackoff: d(c.DeliveryRetryMaxBackoff),
		DeliveryMaxAttempts: c.DeliveryMaxAttempts, DeliveryAckTimeout: d(c.DeliveryAckTimeout),
		WSSReadTimeout: d(c.WSSReadTimeout), WSSWriteTimeout: d(c.WSSWriteTimeout),
		WSSPingInterval: d(c.WSSPingInterval), WSSHandshakeTimeout: d(c.WSSHandshakeTimeout),
		WSSMaxConnections: c.WSSMaxConnections, WSSMaxConnPerIP: c.WSSMaxConnPerIP,
		WSSAcceptQPS: c.WSSAcceptQPS, WSSAcceptBurst: c.WSSAcceptBurst,
		OwnerLiveGuardTTL: d(c.OwnerLiveGuardTTL),
		SkillMaxReadBytes: c.SkillMaxReadBytes, SkillPollFallback: optDur(c.SkillPollFallback),
		BindingsMode: bindingsMode(c.BindingsStrict),
		SkillWrite:   map[bool]string{true: "on", false: "off"}[c.SkillWrite],
	}
}

func optDur(v time.Duration) string {
	if v <= 0 {
		return ""
	}
	return v.String()
}

func bindingsMode(strict bool) string {
	if strict {
		return "strict"
	}
	return "open"
}

// ApplyPolicy returns a copy of base with the operational fields replaced by
// p. Trust anchors on base are preserved. The error names the rejected field
// and contains no secret material.
func ApplyPolicy(base config.Config, p Policy) (config.Config, error) {
	out := base
	var err error
	if out.LogLevel, err = oneOf("logLevel", p.LogLevel, "debug", "info", "warn", "error"); err != nil {
		return base, err
	}
	if out.LogFormat, err = oneOf("logFormat", p.LogFormat, "json", "text"); err != nil {
		return base, err
	}
	if out.InviteTTL, err = durBetween("inviteTtl", p.InviteTTL, time.Minute, maxBearerTTL); err != nil {
		return base, err
	}
	if out.PairingTTL, err = durBetween("pairingTtl", p.PairingTTL, time.Minute, maxLongTTL); err != nil {
		return base, err
	}
	if out.EnrollChallengeTTL, err = durBetween("enrollChallengeTtl", p.EnrollChallengeTTL, minChallenge, maxChallenge); err != nil {
		return base, err
	}
	if out.EnrollGrantTTL, err = durBetween("enrollGrantTtl", p.EnrollGrantTTL, minGrant, maxGrant); err != nil {
		return base, err
	}
	if out.ConversationIdleTTL, err = durBetween("conversationIdleTtl", p.ConversationIdleTTL, 5*time.Minute, maxLongTTL); err != nil {
		return base, err
	}
	if out.ClarificationTimeout, err = durBetween("clarificationTimeout", p.ClarificationTimeout, time.Minute, maxBearerTTL); err != nil {
		return base, err
	}
	if out.TurnTimeout, err = durBetween("turnTimeout", p.TurnTimeout, 30*time.Second, maxBearerTTL); err != nil {
		return base, err
	}
	if out.MaxMessageBytes, err = intBetween("maxMessageBytes", p.MaxMessageBytes, minMessageBytes, maxMessageBytes); err != nil {
		return base, err
	}
	if out.MaxMessageBodyBytes, err = intBetween("maxMessageBodyBytes", p.MaxMessageBodyBytes, 1024, out.MaxMessageBytes); err != nil {
		return base, err
	}
	if out.PeerQPS, err = floatBetween("peerQps", p.PeerQPS, 0.1, 1_000_000); err != nil {
		return base, err
	}
	if out.PeerBurst, err = intBetween("peerBurst", p.PeerBurst, 1, 1_000_000); err != nil {
		return base, err
	}
	if out.PeerMaxConcurrentTurns, err = intBetween("peerMaxConcurrentTurns", p.PeerMaxConcurrentTurns, 1, 10_000); err != nil {
		return base, err
	}
	if out.PeerDailyRequestCap, err = intBetween("peerDailyRequestCap", p.PeerDailyRequestCap, 1, 100_000_000); err != nil {
		return base, err
	}
	if out.DeliveryRetryBaseBackoff, err = durBetween("deliveryRetryBaseBackoff", p.DeliveryRetryBaseBackoff, 100*time.Millisecond, 5*time.Minute); err != nil {
		return base, err
	}
	if out.DeliveryRetryMaxBackoff, err = durBetween("deliveryRetryMaxBackoff", p.DeliveryRetryMaxBackoff, out.DeliveryRetryBaseBackoff, time.Hour); err != nil {
		return base, err
	}
	if out.DeliveryMaxAttempts, err = intBetween("deliveryMaxAttempts", p.DeliveryMaxAttempts, 1, 100); err != nil {
		return base, err
	}
	if out.DeliveryAckTimeout, err = durBetween("deliveryAckTimeout", p.DeliveryAckTimeout, time.Second, 2*time.Minute); err != nil {
		return base, err
	}
	if out.WSSReadTimeout, err = durBetween("wssReadTimeout", p.WSSReadTimeout, 15*time.Second, 10*time.Minute); err != nil {
		return base, err
	}
	if out.WSSWriteTimeout, err = durBetween("wssWriteTimeout", p.WSSWriteTimeout, time.Second, time.Minute); err != nil {
		return base, err
	}
	if out.WSSPingInterval, err = durBetween("wssPingInterval", p.WSSPingInterval, 5*time.Second, 5*time.Minute); err != nil {
		return base, err
	}
	if out.WSSPingInterval >= out.WSSReadTimeout {
		return base, rejectf("wssPingInterval must be shorter than wssReadTimeout")
	}
	if out.WSSHandshakeTimeout, err = durBetween("wssHandshakeTimeout", p.WSSHandshakeTimeout, 2*time.Second, time.Minute); err != nil {
		return base, err
	}
	if out.WSSMaxConnections, err = intBetween("wssMaxConnections", p.WSSMaxConnections, 1, 100_000); err != nil {
		return base, err
	}
	if out.WSSMaxConnPerIP, err = intBetween("wssMaxConnPerIp", p.WSSMaxConnPerIP, 1, out.WSSMaxConnections); err != nil {
		return base, err
	}
	if out.WSSAcceptQPS, err = floatBetween("wssAcceptQps", p.WSSAcceptQPS, 0.1, 100_000); err != nil {
		return base, err
	}
	if out.WSSAcceptBurst, err = intBetween("wssAcceptBurst", p.WSSAcceptBurst, 1, 100_000); err != nil {
		return base, err
	}
	if out.OwnerLiveGuardTTL, err = durBetween("ownerLiveGuardTtl", p.OwnerLiveGuardTTL, minLiveGuard, maxLiveGuard); err != nil {
		return base, err
	}
	if p.SkillMaxReadBytes != 0 {
		if out.SkillMaxReadBytes, err = intBetween("skillMaxReadBytes", p.SkillMaxReadBytes, 4096, 1<<20); err != nil {
			return base, err
		}
	}
	if strings.TrimSpace(p.SkillPollFallback) != "" {
		if out.SkillPollFallback, err = durBetween("skillPollFallback", p.SkillPollFallback, 5*time.Second, 10*time.Minute); err != nil {
			return base, err
		}
	}
	if strings.TrimSpace(p.BindingsMode) != "" {
		mode, err := oneOf("bindingsMode", p.BindingsMode, "strict", "open")
		if err != nil {
			return base, err
		}
		out.BindingsStrict = mode == "strict"
	}
	if strings.TrimSpace(p.SkillWrite) != "" {
		mode, err := oneOf("skillWrite", p.SkillWrite, "on", "off")
		if err != nil {
			return base, err
		}
		out.SkillWrite = mode == "on"
	}
	return out, nil
}

// Reject is a panel input error safe to show to the admin. Internal failures
// are plain errors and must not be copied into an HTTP body.
type Reject struct{ Reason string }

func (r *Reject) Error() string { return r.Reason }

func rejectf(format string, args ...any) error {
	return &Reject{Reason: fmt.Sprintf(format, args...)}
}

func oneOf(field, value string, allowed ...string) (string, error) {
	value = strings.TrimSpace(value)
	for _, a := range allowed {
		if value == a {
			return value, nil
		}
	}
	return "", rejectf("%s must be one of %s", field, strings.Join(allowed, "|"))
}

func durBetween(field, raw string, min, max time.Duration) (time.Duration, error) {
	d, err := time.ParseDuration(strings.TrimSpace(raw))
	if err != nil || d < min || d > max {
		return 0, rejectf("%s must be from %s to %s", field, min, max)
	}
	return d, nil
}

func intBetween(field string, n, min, max int) (int, error) {
	if n < min || n > max {
		return 0, rejectf("%s must be from %d to %d", field, min, max)
	}
	return n, nil
}

func floatBetween(field string, n, min, max float64) (float64, error) {
	if math.IsNaN(n) || math.IsInf(n, 0) || n < min || n > max {
		return 0, rejectf("%s must be from %v to %v", field, min, max)
	}
	return n, nil
}
