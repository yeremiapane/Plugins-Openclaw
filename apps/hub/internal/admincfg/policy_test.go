package admincfg

import (
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
)

func baseConfig() config.Config {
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
		OwnerGrantSecret:  "super-secret-value-that-must-survive-the-overlay",
		PublicURL:         "https://hub.example",
	}
}

func TestApplyPolicyKeepsTrustAnchorsAndAllowsLargeQPS(t *testing.T) {
	base := baseConfig()
	p := PolicyFrom(base)
	p.PeerQPS = 100000
	p.InviteTTL = "45m"
	got, err := ApplyPolicy(base, p)
	if err != nil {
		t.Fatal(err)
	}
	if got.PeerQPS != 100000 || got.InviteTTL != 45*time.Minute {
		t.Fatalf("policy not applied: qps %v ttl %s", got.PeerQPS, got.InviteTTL)
	}
	if got.OwnerGrantSecret != base.OwnerGrantSecret || got.PublicURL != base.PublicURL {
		t.Fatal("trust anchors or public url changed")
	}
}

func TestApplyPolicyRejectsZeroAndInvertedBounds(t *testing.T) {
	base := baseConfig()
	p := PolicyFrom(base)
	p.PeerQPS = 0
	if _, err := ApplyPolicy(base, p); err == nil {
		t.Fatal("zero qps accepted")
	}
	p = PolicyFrom(base)
	p.MaxMessageBodyBytes = p.MaxMessageBytes + 1
	if _, err := ApplyPolicy(base, p); err == nil {
		t.Fatal("body larger than message accepted")
	}
	p = PolicyFrom(base)
	p.DeliveryRetryMaxBackoff = "1ms"
	p.DeliveryRetryBaseBackoff = "1s"
	if _, err := ApplyPolicy(base, p); err == nil {
		t.Fatal("max backoff below base accepted")
	}
}

func TestApplyPolicyRejectsLockoutValues(t *testing.T) {
	base := baseConfig()
	p := PolicyFrom(base)
	p.OwnerLiveGuardTTL = "1s"
	if _, err := ApplyPolicy(base, p); err == nil {
		t.Fatal("1s live-guard accepted")
	}
	p = PolicyFrom(base)
	p.OwnerLiveGuardTTL = "11m"
	if _, err := ApplyPolicy(base, p); err == nil {
		t.Fatal("11m live-guard accepted")
	}
	p = PolicyFrom(base)
	p.OwnerLiveGuardTTL = "10m"
	if _, err := ApplyPolicy(base, p); err != nil {
		t.Fatal(err)
	}
	p = PolicyFrom(base)
	p.EnrollChallengeTTL = "16m"
	if _, err := ApplyPolicy(base, p); err == nil {
		t.Fatal("16m challenge accepted")
	}
	p = PolicyFrom(base)
	p.EnrollGrantTTL = "2h"
	if _, err := ApplyPolicy(base, p); err == nil {
		t.Fatal("2h grant accepted")
	}
	p = PolicyFrom(base)
	p.MaxMessageBytes = 1
	if _, err := ApplyPolicy(base, p); err == nil {
		t.Fatal("1-byte message cap accepted")
	}
}

func TestValidateEdge(t *testing.T) {
	if _, err := ValidateEdge(EdgeInput{Mode: "domain", Domain: ""}); err == nil {
		t.Fatal("domain mode without a name")
	}
	if _, err := ValidateEdge(EdgeInput{Mode: "domain", Domain: "https://evil.example/x"}); err == nil {
		t.Fatal("url accepted as a domain")
	}
	got, err := ValidateEdge(EdgeInput{Mode: "ngrok", Domain: "Hub.Example.com", Token: "abcdEFG_1234"})
	if err != nil {
		t.Fatal(err)
	}
	if got.Domain != "hub.example.com" {
		t.Fatalf("domain %q", got.Domain)
	}
	if !PublicOrigin("https://hub.example.com") || PublicOrigin("http://hub.example.com") {
		t.Fatal("origin rule")
	}
	if !PublicOrigin("http://127.0.0.1:8080") {
		t.Fatal("loopback http should be allowed")
	}
}

func TestLongLifetimeBounds(t *testing.T) {
	day := 24 * time.Hour
	cases := []struct {
		field string
		set   func(*Policy, string)
		max   time.Duration
	}{
		{"conversationIdleTtl", func(p *Policy, v string) { p.ConversationIdleTTL = v }, 365 * day},
		{"pairingTtl", func(p *Policy, v string) { p.PairingTTL = v }, 365 * day},
		{"inviteTtl", func(p *Policy, v string) { p.InviteTTL = v }, 30 * day},
		{"clarificationTimeout", func(p *Policy, v string) { p.ClarificationTimeout = v }, 30 * day},
		{"turnTimeout", func(p *Policy, v string) { p.TurnTimeout = v }, 30 * day},
	}
	base := baseConfig()
	for _, tc := range cases {
		p := PolicyFrom(base)
		tc.set(&p, tc.max.String())
		if _, err := ApplyPolicy(base, p); err != nil {
			t.Errorf("%s at its maximum %s was rejected: %v", tc.field, tc.max, err)
		}
		tc.set(&p, (tc.max + time.Hour).String())
		if _, err := ApplyPolicy(base, p); err == nil {
			t.Errorf("%s above %s was accepted", tc.field, tc.max)
		}
	}
}

func TestSkillAndBindingPolicy(t *testing.T) {
	base := config.Config{BindingsStrict: true, SkillMaxReadBytes: 131072, SkillPollFallback: time.Minute}
	p := PolicyFrom(base)
	if p.BindingsMode != "strict" {
		t.Fatalf("mode %q", p.BindingsMode)
	}
	// Fields absent from an older document keep the environment values.
	got, err := ApplyPolicy(base, Policy{
		LogLevel: "info", LogFormat: "json", InviteTTL: "1h", PairingTTL: "1h", EnrollChallengeTTL: "2m", EnrollGrantTTL: "5m",
		ConversationIdleTTL: "1h", ClarificationTimeout: "1h", TurnTimeout: "5m", MaxMessageBytes: 65536, MaxMessageBodyBytes: 4096,
		PeerQPS: 5, PeerBurst: 10, PeerMaxConcurrentTurns: 4, PeerDailyRequestCap: 100,
		DeliveryRetryBaseBackoff: "1s", DeliveryRetryMaxBackoff: "1m", DeliveryMaxAttempts: 5, DeliveryAckTimeout: "10s",
		WSSReadTimeout: "1m", WSSWriteTimeout: "10s", WSSPingInterval: "20s", WSSHandshakeTimeout: "10s",
		WSSMaxConnections: 100, WSSMaxConnPerIP: 10, WSSAcceptQPS: 5, WSSAcceptBurst: 10, OwnerLiveGuardTTL: "2m",
	})
	if err != nil || !got.BindingsStrict || got.SkillMaxReadBytes != 131072 {
		t.Fatalf("legacy doc: %v %+v", err, got)
	}
	p2 := PolicyFrom(got)
	p2.BindingsMode, p2.SkillMaxReadBytes, p2.SkillPollFallback = "open", 1<<20, "30s"
	got, err = ApplyPolicy(got, p2)
	if err != nil || got.BindingsStrict || got.SkillMaxReadBytes != 1<<20 || got.SkillPollFallback != 30*time.Second {
		t.Fatalf("open: %v %+v", err, got)
	}
	for _, bad := range []Policy{{BindingsMode: "loose"}, {SkillMaxReadBytes: 10}, {SkillPollFallback: "1s"}} {
		q := p2
		if bad.BindingsMode != "" {
			q.BindingsMode = bad.BindingsMode
		}
		if bad.SkillMaxReadBytes != 0 {
			q.SkillMaxReadBytes = bad.SkillMaxReadBytes
		}
		if bad.SkillPollFallback != "" {
			q.SkillPollFallback = bad.SkillPollFallback
		}
		if _, err := ApplyPolicy(got, q); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
}

func TestSkillWritePolicy(t *testing.T) {
	base := config.Config{SkillWrite: true}
	if PolicyFrom(base).SkillWrite != "on" {
		t.Fatal("not on")
	}
	// An older document without the field keeps the environment value.
	legacy, err := ApplyPolicy(base, validBase())
	if err != nil || !legacy.SkillWrite {
		t.Fatalf("legacy: %v %+v", err, legacy)
	}
	off := validBase()
	off.SkillWrite = "off"
	got, err := ApplyPolicy(base, off)
	if err != nil || got.SkillWrite {
		t.Fatalf("off: %v %+v", err, got)
	}
	bad := validBase()
	bad.SkillWrite = "maybe"
	if _, err := ApplyPolicy(base, bad); err == nil {
		t.Fatal("accepted maybe")
	}
}

func validBase() Policy {
	return Policy{
		LogLevel: "info", LogFormat: "json", InviteTTL: "1h", PairingTTL: "1h", EnrollChallengeTTL: "2m", EnrollGrantTTL: "5m",
		ConversationIdleTTL: "1h", ClarificationTimeout: "1h", TurnTimeout: "5m", MaxMessageBytes: 65536, MaxMessageBodyBytes: 4096,
		PeerQPS: 5, PeerBurst: 10, PeerMaxConcurrentTurns: 4, PeerDailyRequestCap: 100,
		DeliveryRetryBaseBackoff: "1s", DeliveryRetryMaxBackoff: "1m", DeliveryMaxAttempts: 5, DeliveryAckTimeout: "10s",
		WSSReadTimeout: "1m", WSSWriteTimeout: "10s", WSSPingInterval: "20s", WSSHandshakeTimeout: "10s",
		WSSMaxConnections: 100, WSSMaxConnPerIP: 10, WSSAcceptQPS: 5, WSSAcceptBurst: 10, OwnerLiveGuardTTL: "2m",
	}
}
