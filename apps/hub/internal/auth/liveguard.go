package auth

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	"github.com/openclaw/superlink/hub/internal/metrics"
)

// Live guards add fresh, single-use, action/resource-bound Ed25519 owner intent
// beyond the identity established by a bearer token.

// liveGuardTag domain-separates live-guard signatures.
const liveGuardTag = "openclaw-superlink:live-guard:v1"

// minGuardNonceLen requires 128-bit entropy.
const minGuardNonceLen = 16

// maxGuardClockSkew tolerates a small amount of client clock lead so a proof
// stamped slightly in the future is not spuriously rejected.
const maxGuardClockSkew = 30 * time.Second

// maxLiveGuardNonceTTL is the longest freshness window the admin policy allows.
// A spent nonce is kept at least this long, even when the current window is
// shorter, so raising the TTL later cannot make that proof usable again.
const maxLiveGuardNonceTTL = 10 * time.Minute

// GuardProof carries raw-base64url nonce/signature and a Unix timestamp.
type GuardProof struct {
	Nonce     string `json:"nonce"`
	IssuedAt  int64  `json:"issuedAt"`
	Signature string `json:"signature"`
}

// EncodeGuardToken packs a proof into the opaque guardToken string used across
// the enrollment OwnerGuard seam.
func EncodeGuardToken(p GuardProof) string {
	b, _ := json.Marshal(p)
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeGuardToken(token string) (GuardProof, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(token))
	if err != nil {
		return GuardProof{}, false
	}
	var p GuardProof
	if err := json.Unmarshal(raw, &p); err != nil {
		return GuardProof{}, false
	}
	return p, true
}

// GuardMessage returns the canonical action/resource-bound signing payload.
func GuardMessage(action, resourceID string, nonce []byte, issuedAt int64) []byte {
	var b strings.Builder
	b.WriteString(liveGuardTag)
	b.WriteByte('\n')
	b.WriteString(action)
	b.WriteByte('\n')
	b.WriteString(resourceID)
	b.WriteByte('\n')
	b.WriteString(base64.RawURLEncoding.EncodeToString(nonce))
	b.WriteByte('\n')
	b.WriteString(strconv.FormatInt(issuedAt, 10))
	return []byte(b.String())
}

// LiveGuard verifies freshness, key ownership, binding, and single-use nonce.
type LiveGuard struct {
	keyring  enrollment.OwnerKeyring
	verifier enrollment.Verifier
	clock    domain.Clock
	ttl      time.Duration
	ttlNanos atomic.Int64
	nonces   guardNonceStore
}

// guardNonceStore permits durable production and local test implementations.
type guardNonceStore interface {
	ConsumeGuardNonce(ctx context.Context, key string, now, expiry time.Time) (bool, error)
}

// NewLiveGuard clamps invalid TTLs to a bounded default.
func NewLiveGuard(keyring enrollment.OwnerKeyring, verifier enrollment.Verifier, clock domain.Clock, ttl time.Duration, stores ...guardNonceStore) *LiveGuard {
	if ttl <= 0 {
		ttl = 2 * time.Minute
	}
	nonces := guardNonceStore(&nonceStore{seen: map[string]time.Time{}})
	if len(stores) > 0 && stores[0] != nil {
		nonces = stores[0]
	}
	g := &LiveGuard{
		keyring:  keyring,
		verifier: verifier,
		clock:    clock,
		ttl:      ttl,
		nonces:   nonces,
	}
	g.ttlNanos.Store(int64(ttl))
	return g
}

// SetTTL replaces the freshness window. Proofs already in flight are judged
// against the new window.
func (g *LiveGuard) SetTTL(ttl time.Duration) {
	if g == nil || ttl <= 0 {
		return
	}
	g.ttl = ttl
	g.ttlNanos.Store(int64(ttl))
}

func (g *LiveGuard) freshness() time.Duration {
	if n := g.ttlNanos.Load(); n > 0 {
		return time.Duration(n)
	}
	return g.ttl
}

// VerifyLiveGuard fails closed and consumes a nonce only after signature verification.
func (g *LiveGuard) VerifyLiveGuard(ctx context.Context, ownerID, guardToken string, binding enrollment.GuardBinding) bool {
	if g == nil {
		return false
	}
	p, ok := decodeGuardToken(guardToken)
	if !ok {
		metrics.AuthLiveGuardFailuresTotal.WithLabelValues(metrics.ReasonGuardMalformedToken).Inc()
		return false
	}
	nonce, err := base64.RawURLEncoding.DecodeString(p.Nonce)
	if err != nil || len(nonce) < minGuardNonceLen {
		metrics.AuthLiveGuardFailuresTotal.WithLabelValues(metrics.ReasonGuardMalformedNonce).Inc()
		return false
	}
	sig, err := base64.RawURLEncoding.DecodeString(p.Signature)
	if err != nil {
		metrics.AuthLiveGuardFailuresTotal.WithLabelValues(metrics.ReasonGuardMalformedSig).Inc()
		return false
	}

	now := g.clock.Now()
	issued := time.Unix(p.IssuedAt, 0).UTC()
	if issued.After(now.Add(maxGuardClockSkew)) {
		metrics.AuthLiveGuardFailuresTotal.WithLabelValues(metrics.ReasonGuardFutureTimestamp).Inc()
		return false // stamped too far in the future
	}
	if now.Sub(issued) > g.freshness() {
		metrics.AuthLiveGuardFailuresTotal.WithLabelValues(metrics.ReasonGuardStale).Inc()
		return false // outside the freshness window
	}

	pub, ok := g.keyring.OwnerPublicKey(ctx, ownerID)
	if !ok {
		metrics.AuthLiveGuardFailuresTotal.WithLabelValues(metrics.ReasonGuardUnknownOwnerKey).Inc()
		return false
	}
	// PairingID is the interface's generic resource binding.
	msg := GuardMessage(binding.Action, binding.PairingID, nonce, p.IssuedAt)
	if !g.verifier.Verify(pub, msg, sig) {
		metrics.AuthLiveGuardFailuresTotal.WithLabelValues(metrics.ReasonGuardBadSignature).Inc()
		return false
	}

	// Spend only valid proofs, scoped by owner and action. The record outlives
	// the current window so a later increase cannot revive this nonce.
	key := ownerID + "|" + binding.Action + "|" + hex.EncodeToString(nonce)
	hold := g.freshness()
	if hold < maxLiveGuardNonceTTL {
		hold = maxLiveGuardNonceTTL
	}
	consumed, err := g.nonces.ConsumeGuardNonce(ctx, key, now, issued.Add(hold))
	if err != nil || !consumed {
		metrics.AuthLiveGuardFailuresTotal.WithLabelValues(metrics.ReasonGuardReplayedNonce).Inc()
		return false
	}
	return true
}

var _ enrollment.OwnerGuard = (*LiveGuard)(nil)

// nonceStore keeps spent nonces until their proof window closes.
type nonceStore struct {
	mu   sync.Mutex
	seen map[string]time.Time // key -> expiry (issuedAt + ttl)
}

// ConsumeGuardNonce atomically records unseen keys and prunes expired entries.
func (n *nonceStore) ConsumeGuardNonce(_ context.Context, key string, now, expiry time.Time) (bool, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	for k, exp := range n.seen {
		if now.After(exp) {
			delete(n.seen, k)
		}
	}
	if _, ok := n.seen[key]; ok {
		return false, nil
	}
	n.seen[key] = expiry
	return true, nil
}
