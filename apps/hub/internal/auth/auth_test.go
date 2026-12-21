package auth

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
)

// --- Identity context round trip ---

func TestWithIdentityRoundTrip(t *testing.T) {
	id := Identity{OwnerID: "own_1", Scopes: NewScopeSet(ScopePeerList)}
	ctx := WithIdentity(context.Background(), id)
	got, ok := IdentityFrom(ctx)
	if !ok {
		t.Fatalf("IdentityFrom: ok = false, want true")
	}
	if got.OwnerID != "own_1" || !got.Scopes.Has(ScopePeerList) {
		t.Fatalf("IdentityFrom = %+v, want OwnerID=own_1 with ScopePeerList", got)
	}
}

func TestIdentityFromMissing(t *testing.T) {
	_, ok := IdentityFrom(context.Background())
	if ok {
		t.Fatalf("IdentityFrom on empty context: ok = true, want false")
	}
}

// --- ScopeSet ---

func TestNewScopeSetAndHas(t *testing.T) {
	s := NewScopeSet(ScopePeerList, ScopePeerInvite)
	if !s.Has(ScopePeerList) || !s.Has(ScopePeerInvite) {
		t.Fatalf("expected both granted scopes present")
	}
	if s.Has(ScopePeerRevoke) {
		t.Fatalf("ungranted scope must not be present")
	}
	empty := NewScopeSet()
	if empty.Has(ScopePeerList) {
		t.Fatalf("empty scope set must not grant anything")
	}
}

func TestAllOwnerScopesGrantsEveryKnownScope(t *testing.T) {
	all := AllOwnerScopes()
	want := []Scope{
		ScopePeerInvite, ScopePeerList, ScopePeerRevoke,
		ScopeConversationInit, ScopeConversationAsk, ScopeClarificationAnswer,
		ScopePairingApprove, ScopePairingReject, ScopePairingRead,
		ScopeAttachmentUpload, ScopeAttachmentRead,
		ScopeMessageRead, ScopePeerDescribe, ScopeConversationSubscribe, ScopeBindingRead, ScopeBindingWrite,
		ScopeLinkRead, ScopeLinkWrite, ScopeGovernanceRead, ScopeGovernanceWrite, ScopeHealthRead, ScopeHealthWrite,
		ScopeAgentRead, ScopeAgentWrite,
		ScopeSkillRead, ScopeSkillWrite, ScopeSkillExec,
		ScopeInviteRead, ScopeConversationRead, ScopeDeliveryRead, ScopeAuditRead, ScopeConfigRead,
	}
	if len(all) != len(want) {
		t.Fatalf("AllOwnerScopes() has %d scopes, want %d", len(all), len(want))
	}
	for _, sc := range want {
		if !all.Has(sc) {
			t.Errorf("AllOwnerScopes() missing %q", sc)
		}
	}
}

// --- NewAuthenticator validation ---

func TestNewAuthenticatorValidation(t *testing.T) {
	validHash := hex.EncodeToString(make([]byte, 32))

	cases := []struct {
		name      string
		ownerID   string
		tokenHash string
		wantErr   bool
	}{
		{"valid", "own_1", validHash, false},
		{"empty owner id", "", validHash, true},
		{"whitespace-only owner id", "   ", validHash, true},
		{"token hash too short", "own_1", "deadbeef", true},
		{"token hash not hex", "own_1", strings.Repeat("z", 64), true},
		{"token hash empty", "own_1", "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a, err := NewAuthenticator(tc.ownerID, tc.tokenHash, nil)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected an error, got authenticator %+v", a)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if a == nil {
				t.Fatalf("expected a non-nil authenticator")
			}
		})
	}
}

func TestNewAuthenticatorNilScopesDefaultsToEmptySet(t *testing.T) {
	a, err := NewAuthenticator("own_1", hex.EncodeToString(make([]byte, 32)), nil)
	if err != nil {
		t.Fatalf("NewAuthenticator: %v", err)
	}
	if a.scopes == nil || len(a.scopes) != 0 {
		t.Fatalf("scopes = %v, want a non-nil empty set", a.scopes)
	}
}

// --- Authenticate ---

func TestAuthenticatorAuthenticate(t *testing.T) {
	rawToken := "s3cr3t-owner-token"
	a := mustAuthenticator(t, "own_1", rawToken, NewScopeSet(ScopePeerList))

	cases := []struct {
		name       string
		authHeader string
		wantOK     bool
	}{
		{"correct bearer", "Bearer " + rawToken, true},
		{"case-insensitive scheme", "BEARER " + rawToken, true},
		{"mixed-case scheme", "bEaReR " + rawToken, true},
		{"wrong token", "Bearer not-the-token", false},
		{"missing header", "", false},
		{"missing scheme prefix", rawToken, false},
		{"basic scheme instead of bearer", "Basic " + rawToken, false},
		{"empty token after prefix", "Bearer ", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, _ := http.NewRequest(http.MethodGet, "https://hub.example.com/v1/peers", nil)
			if tc.authHeader != "" {
				r.Header.Set("Authorization", tc.authHeader)
			}
			id, err := a.Authenticate(r)
			if tc.wantOK {
				if err != nil {
					t.Fatalf("Authenticate: %v", err)
				}
				if id.OwnerID != "own_1" || !id.Scopes.Has(ScopePeerList) {
					t.Fatalf("Authenticate identity = %+v", id)
				}
				return
			}
			if err != ErrUnauthenticated {
				t.Fatalf("Authenticate err = %v, want ErrUnauthenticated", err)
			}
		})
	}
}

func TestAuthenticatorAuthenticateTrimsWhitespaceAroundToken(t *testing.T) {
	rawToken := "s3cr3t-owner-token"
	a := mustAuthenticator(t, "own_1", rawToken, nil)
	r, _ := http.NewRequest(http.MethodGet, "https://hub.example.com/v1/peers", nil)
	r.Header.Set("Authorization", "Bearer   "+rawToken+"  ")
	if _, err := a.Authenticate(r); err != nil {
		t.Fatalf("Authenticate with surrounding whitespace: %v", err)
	}
}

func mustAuthenticator(t *testing.T, ownerID, rawToken string, scopes ScopeSet) *Authenticator {
	t.Helper()
	a, err := NewAuthenticator(ownerID, sha256Hex(rawToken), scopes)
	if err != nil {
		t.Fatalf("NewAuthenticator: %v", err)
	}
	return a
}

// --- LiveGuard ---

type fakeKeyring struct {
	pub []byte
	ok  bool
}

func (f fakeKeyring) OwnerPublicKey(_ context.Context, _ string) ([]byte, bool) {
	return f.pub, f.ok
}

func mintGuardToken(t *testing.T, signer enrollment.Ed25519Signer, action, resourceID string, issuedAt time.Time, nonce []byte) string {
	t.Helper()
	msg := GuardMessage(action, resourceID, nonce, issuedAt.Unix())
	sig := signer.Sign(msg)
	return EncodeGuardToken(GuardProof{
		Nonce:     base64.RawURLEncoding.EncodeToString(nonce),
		IssuedAt:  issuedAt.Unix(),
		Signature: base64.RawURLEncoding.EncodeToString(sig),
	})
}

func testNonce(t *testing.T) []byte {
	t.Helper()
	n := make([]byte, minGuardNonceLen)
	if _, err := rand.Read(n); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	return n
}

func TestLiveGuardNilReceiverFailsClosed(t *testing.T) {
	var g *LiveGuard
	if g.VerifyLiveGuard(context.Background(), "own_1", "token", enrollment.GuardBinding{Action: "a", PairingID: "p"}) {
		t.Fatalf("nil *LiveGuard must fail closed")
	}
}

func TestLiveGuardRaisingTheTTLDoesNotReviveASpentProof(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	signer := enrollment.NewEd25519Signer(priv)
	clock := domain.NewManualClock(time.Now())
	g := NewLiveGuard(fakeKeyring{pub: pub, ok: true}, enrollment.Ed25519Verifier{}, clock, 2*time.Minute)
	binding := enrollment.GuardBinding{Action: "peer.revoke", PairingID: "peer_1"}
	token := mintGuardToken(t, signer, binding.Action, binding.PairingID, clock.Now(), testNonce(t))
	if !g.VerifyLiveGuard(context.Background(), "own_1", token, binding) {
		t.Fatal("fresh proof")
	}
	clock.Advance(3 * time.Minute)
	g.SetTTL(10 * time.Minute)
	if g.VerifyLiveGuard(context.Background(), "own_1", token, binding) {
		t.Fatal("a spent proof must stay spent after the freshness window grows")
	}
}

func TestLiveGuardAcceptsAFreshValidProofAndConsumesTheNonce(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	signer := enrollment.NewEd25519Signer(priv)
	clock := domain.NewManualClock(time.Now())
	g := NewLiveGuard(fakeKeyring{pub: pub, ok: true}, enrollment.Ed25519Verifier{}, clock, 2*time.Minute)
	binding := enrollment.GuardBinding{Action: "peer.revoke", PairingID: "peer_1"}
	nonce := testNonce(t)
	token := mintGuardToken(t, signer, binding.Action, binding.PairingID, clock.Now(), nonce)

	if !g.VerifyLiveGuard(context.Background(), "own_1", token, binding) {
		t.Fatalf("expected a fresh, correctly signed proof to verify")
	}
	if g.VerifyLiveGuard(context.Background(), "own_1", token, binding) {
		t.Fatalf("replaying the same proof must be rejected")
	}
}

func TestLiveGuardRejectionReasons(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	signer := enrollment.NewEd25519Signer(priv)
	binding := enrollment.GuardBinding{Action: "peer.revoke", PairingID: "peer_1"}

	newGuard := func(clock domain.Clock, keyring enrollment.OwnerKeyring) *LiveGuard {
		return NewLiveGuard(keyring, enrollment.Ed25519Verifier{}, clock, 2*time.Minute)
	}
	validKeyring := fakeKeyring{pub: pub, ok: true}

	t.Run("malformed token", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		g := newGuard(clock, validKeyring)
		if g.VerifyLiveGuard(context.Background(), "own_1", "not-base64url-json!!", binding) {
			t.Fatalf("malformed token must be rejected")
		}
	})

	t.Run("malformed nonce", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		g := newGuard(clock, validKeyring)
		token := EncodeGuardToken(GuardProof{Nonce: "ab", IssuedAt: clock.Now().Unix(), Signature: base64.RawURLEncoding.EncodeToString(make([]byte, ed25519.SignatureSize))})
		if g.VerifyLiveGuard(context.Background(), "own_1", token, binding) {
			t.Fatalf("nonce shorter than minGuardNonceLen must be rejected")
		}
	})

	t.Run("malformed signature", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		g := newGuard(clock, validKeyring)
		nonce := testNonce(t)
		token := EncodeGuardToken(GuardProof{
			Nonce:     base64.RawURLEncoding.EncodeToString(nonce),
			IssuedAt:  clock.Now().Unix(),
			Signature: "not-valid-base64url!!",
		})
		if g.VerifyLiveGuard(context.Background(), "own_1", token, binding) {
			t.Fatalf("non-base64url signature must be rejected")
		}
	})

	t.Run("future timestamp beyond skew", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		g := newGuard(clock, validKeyring)
		nonce := testNonce(t)
		token := mintGuardToken(t, signer, binding.Action, binding.PairingID, clock.Now().Add(time.Minute), nonce)
		if g.VerifyLiveGuard(context.Background(), "own_1", token, binding) {
			t.Fatalf("a proof stamped a minute in the future must be rejected")
		}
	})

	t.Run("stale beyond ttl", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		g := newGuard(clock, validKeyring)
		nonce := testNonce(t)
		issuedAt := clock.Now()
		token := mintGuardToken(t, signer, binding.Action, binding.PairingID, issuedAt, nonce)
		clock.Advance(3 * time.Minute)
		if g.VerifyLiveGuard(context.Background(), "own_1", token, binding) {
			t.Fatalf("a proof older than the TTL must be rejected")
		}
	})

	t.Run("unknown owner key", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		g := newGuard(clock, fakeKeyring{ok: false})
		nonce := testNonce(t)
		token := mintGuardToken(t, signer, binding.Action, binding.PairingID, clock.Now(), nonce)
		if g.VerifyLiveGuard(context.Background(), "own_1", token, binding) {
			t.Fatalf("an owner with no known key must be rejected")
		}
	})

	t.Run("bad signature", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		g := newGuard(clock, validKeyring)
		nonce := testNonce(t)
		// Sign a different binding than the one presented to VerifyLiveGuard.
		token := mintGuardToken(t, signer, "a-different-action", binding.PairingID, clock.Now(), nonce)
		if g.VerifyLiveGuard(context.Background(), "own_1", token, binding) {
			t.Fatalf("a signature over a different action/resource must be rejected")
		}
	})
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// The dashboard BFF re-implements GuardMessage in another module; this golden
// value must equal the one in apps/dashboard/write_test.go.
func TestGuardMessageGoldenMatchesDashboard(t *testing.T) {
	got := string(GuardMessage("peer.revoke", "peer_1", []byte("0123456789abcdef"), 1700000000))
	want := "openclaw-superlink:live-guard:v1\npeer.revoke\npeer_1\nMDEyMzQ1Njc4OWFiY2RlZg\n1700000000"
	if got != want {
		t.Fatalf("guard message drifted:\n%q\n%q", got, want)
	}
}

// A proof signed by the dashboard key verifies on a guard that holds that key,
// and is refused by the owner's guard (and vice versa).
func TestDashboardKeyIsSeparateFromOwnerKey(t *testing.T) {
	ownerPub, ownerPriv, _ := ed25519.GenerateKey(rand.Reader)
	dashPub, dashPriv, _ := ed25519.GenerateKey(rand.Reader)
	clock := domain.NewManualClock(time.Now())
	ownerGuard := NewLiveGuard(fakeKeyring{pub: ownerPub, ok: true}, enrollment.Ed25519Verifier{}, clock, 2*time.Minute)
	dashGuard := NewLiveGuard(fakeKeyring{pub: dashPub, ok: true}, enrollment.Ed25519Verifier{}, clock, 2*time.Minute)
	b := enrollment.GuardBinding{Action: "peer.invite"}

	dashTok := mintGuardToken(t, enrollment.NewEd25519Signer(dashPriv), b.Action, "", clock.Now(), testNonce(t))
	if ownerGuard.VerifyLiveGuard(context.Background(), "own_1", dashTok, b) {
		t.Fatal("owner guard accepted a dashboard-signed proof")
	}
	if !dashGuard.VerifyLiveGuard(context.Background(), "own_1", dashTok, b) {
		t.Fatal("dashboard guard refused its own proof")
	}
	ownerTok := mintGuardToken(t, enrollment.NewEd25519Signer(ownerPriv), b.Action, "", clock.Now(), testNonce(t))
	if dashGuard.VerifyLiveGuard(context.Background(), "own_1", ownerTok, b) {
		t.Fatal("dashboard guard accepted an owner-signed proof")
	}
}
