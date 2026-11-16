package enrollment

import (
	"encoding/base64"
	"errors"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// --- newGrantStore validation ---

func TestNewGrantStoreValidation(t *testing.T) {
	t.Run("rejects a too-short secret", func(t *testing.T) {
		if _, err := newGrantStore(make([]byte, MinGrantSecretLen-1), time.Minute, 1); !errors.Is(err, domain.ErrValidation) {
			t.Fatalf("err = %v, want validation", err)
		}
	})

	t.Run("accepts exactly the minimum secret length", func(t *testing.T) {
		if _, err := newGrantStore(make([]byte, MinGrantSecretLen), time.Minute, 1); err != nil {
			t.Fatalf("err = %v, want nil", err)
		}
	})

	t.Run("defaults a non-positive maxActs to 1", func(t *testing.T) {
		g, err := newGrantStore(make([]byte, MinGrantSecretLen), time.Minute, 0)
		if err != nil {
			t.Fatalf("newGrantStore: %v", err)
		}
		if g.maxActs != 1 {
			t.Fatalf("maxActs = %d, want 1", g.maxActs)
		}
	})
}

func newTestGrantStore(t *testing.T, ttl time.Duration, maxActs int) *grantStore {
	t.Helper()
	g, err := newGrantStore(make([]byte, MinGrantSecretLen), ttl, maxActs)
	if err != nil {
		t.Fatalf("newGrantStore: %v", err)
	}
	return g
}

// --- grantStore.issue ---

func TestGrantStoreIssueRequiresBindingFields(t *testing.T) {
	g := newTestGrantStore(t, time.Minute, 1)
	cases := []struct {
		name                           string
		ownerOrigin, target, conv, req string
	}{
		{"missing owner origin", "", "target", "conv", "req"},
		{"missing target", "origin", "", "conv", "req"},
		{"missing conversation", "origin", "target", "", "req"},
		{"missing request", "origin", "target", "conv", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := g.issue(tc.ownerOrigin, tc.target, tc.conv, tc.req, time.Now()); !errors.Is(err, domain.ErrValidation) {
				t.Fatalf("err = %v, want validation", err)
			}
		})
	}
}

func TestGrantStoreIssueHappyPath(t *testing.T) {
	g := newTestGrantStore(t, time.Minute, 1)
	now := time.Now()
	grant, err := g.issue("origin", "target", "conv", "req", now)
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	if grant.Token == "" {
		t.Fatalf("token is empty")
	}
	if grant.TargetPeerID != "target" || grant.ConversationID != "conv" || grant.RequestID != "req" || grant.OwnerOrigin != "origin" {
		t.Fatalf("grant = %+v, binding fields not preserved", grant)
	}
	if !grant.ExpiresAt.Equal(now.Add(time.Minute)) {
		t.Fatalf("ExpiresAt = %v, want %v", grant.ExpiresAt, now.Add(time.Minute))
	}
}

// --- grantStore.verify ---

func TestGrantStoreVerifyHappyPathSingleAction(t *testing.T) {
	g := newTestGrantStore(t, time.Minute, 1)
	now := time.Now()
	grant, err := g.issue("origin", "target", "conv", "req", now)
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	if err := g.verify(grant.Token, "target", "conv", "req", now, true); err != nil {
		t.Fatalf("first verify (consuming): %v", err)
	}
	if err := g.verify(grant.Token, "target", "conv", "req", now, true); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("second verify err = %v, want unauthorized (already spent)", err)
	}
}

func TestGrantStoreVerifyWithoutConsumeDoesNotSpend(t *testing.T) {
	g := newTestGrantStore(t, time.Minute, 1)
	now := time.Now()
	grant, err := g.issue("origin", "target", "conv", "req", now)
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	for i := 0; i < 5; i++ {
		if err := g.verify(grant.Token, "target", "conv", "req", now, false); err != nil {
			t.Fatalf("non-consuming verify %d: %v", i, err)
		}
	}
	if err := g.verify(grant.Token, "target", "conv", "req", now, true); err != nil {
		t.Fatalf("consuming verify after repeated checks: %v", err)
	}
	if err := g.verify(grant.Token, "target", "conv", "req", now, false); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("err after spend = %v, want unauthorized", err)
	}
}

func TestGrantStoreVerifyMultipleActions(t *testing.T) {
	g := newTestGrantStore(t, time.Minute, 2)
	now := time.Now()
	grant, err := g.issue("origin", "target", "conv", "req", now)
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	if err := g.verify(grant.Token, "target", "conv", "req", now, true); err != nil {
		t.Fatalf("first action: %v", err)
	}
	if err := g.verify(grant.Token, "target", "conv", "req", now, true); err != nil {
		t.Fatalf("second action: %v", err)
	}
	if err := g.verify(grant.Token, "target", "conv", "req", now, true); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("third action err = %v, want unauthorized (exhausted)", err)
	}
}

func TestGrantStoreVerifyScopeMismatch(t *testing.T) {
	g := newTestGrantStore(t, time.Minute, 1)
	now := time.Now()
	grant, err := g.issue("origin", "target", "conv", "req", now)
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	cases := []struct {
		name              string
		target, conv, req string
	}{
		{"wrong target", "other", "conv", "req"},
		{"wrong conversation", "target", "other", "req"},
		{"wrong request", "target", "conv", "other"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := g.verify(grant.Token, tc.target, tc.conv, tc.req, now, false); !errors.Is(err, domain.ErrUnauthorized) {
				t.Fatalf("err = %v, want unauthorized", err)
			}
		})
	}
}

func TestGrantStoreVerifyExpired(t *testing.T) {
	g := newTestGrantStore(t, time.Minute, 1)
	now := time.Now()
	grant, err := g.issue("origin", "target", "conv", "req", now)
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	later := now.Add(2 * time.Minute)
	if err := g.verify(grant.Token, "target", "conv", "req", later, false); !errors.Is(err, domain.ErrExpired) {
		t.Fatalf("err = %v, want expired", err)
	}
}

func TestGrantStoreVerifyUnknownOrMalformedToken(t *testing.T) {
	g := newTestGrantStore(t, time.Minute, 1)
	now := time.Now()
	cases := []struct {
		name  string
		token string
	}{
		{"empty token", ""},
		{"no dot separator", "not-a-token"},
		{"unknown grant id", "grant_doesnotexist." + base64.RawURLEncoding.EncodeToString(make([]byte, 32))},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := g.verify(tc.token, "target", "conv", "req", now, false); !errors.Is(err, domain.ErrUnauthorized) {
				t.Fatalf("err = %v, want unauthorized", err)
			}
		})
	}
}

func TestGrantStoreVerifyForgedMACRejected(t *testing.T) {
	g := newTestGrantStore(t, time.Minute, 1)
	now := time.Now()
	grant, err := g.issue("origin", "target", "conv", "req", now)
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	forged := tamperGrantToken(t, grant.Token)
	if err := g.verify(forged, "target", "conv", "req", now, false); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("err = %v, want unauthorized", err)
	}
}

// tamperGrantToken flips a byte in the token's MAC segment, simulating a
// forged/tampered grant token presented by an untrusted caller.
func tamperGrantToken(t *testing.T, token string) string {
	t.Helper()
	id, mac, ok := splitGrantToken(token)
	if !ok {
		t.Fatalf("tamperGrantToken: %q does not parse", token)
	}
	tampered := append([]byte(nil), mac...)
	tampered[0] ^= 0xFF
	return id + "." + base64.RawURLEncoding.EncodeToString(tampered)
}

// --- splitGrantToken edge cases ---

func TestSplitGrantToken(t *testing.T) {
	validMAC := base64.RawURLEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef"))
	cases := []struct {
		name   string
		token  string
		wantOK bool
	}{
		{"valid", "grant_abc." + validMAC, true},
		{"empty", "", false},
		{"no dot", "grant_abc", false},
		{"empty id", "." + validMAC, false},
		{"empty mac segment", "grant_abc.", false},
		{"mac not valid base64url", "grant_abc.not-valid-base64!!", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, ok := splitGrantToken(tc.token)
			if ok != tc.wantOK {
				t.Fatalf("splitGrantToken(%q) ok = %v, want %v", tc.token, ok, tc.wantOK)
			}
		})
	}
}
