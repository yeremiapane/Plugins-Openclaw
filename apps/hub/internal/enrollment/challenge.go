package enrollment

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// This file defines every signed message layout plus the single-use, anti-replay
// nonce store used for peer connection challenge/response. All layouts are
// domain-separated and reconstructable purely from persisted (non-secret)
// pairing fields so verification needs no stored raw secret.

// Domain-separation tags. Changing a tag invalidates every signature of that
// kind, which is intentional (versioned protocol).
const (
	tagPoP      = "openclaw-superlink:pop:v1"
	tagApproval = "openclaw-superlink:approval:v1"
	tagPeerAuth = "openclaw-superlink:peer-auth:v1"
)

// popMessage is the proof-of-possession B signs with its new private key to
// prove it controls peerPublicKey for THIS invite. Binding to the token hash
// stops a PoP captured for one invite from being replayed onto another.
func popMessage(tokenHash, peerPublicKey []byte) []byte {
	var b strings.Builder
	b.WriteString(tagPoP)
	b.WriteByte('\n')
	b.WriteString(hex.EncodeToString(tokenHash))
	b.WriteByte('\n')
	b.WriteString(hex.EncodeToString(peerPublicKey))
	return []byte(b.String())
}

// approvalMessage is the canonical consent an operator signs. It binds the
// approval to the pairing id, invite id, BOTH key fingerprints, the committed
// verification nonce hash, the pairing expiry and the signing side. A signed
// approval therefore cannot be replayed onto a different pairing, key, or side,
// nor reused after expiry (PAIR-07).
func approvalMessage(p domain.Pairing, side domain.ActorSide) []byte {
	var b strings.Builder
	b.WriteString(tagApproval)
	b.WriteByte('\n')
	b.WriteString(p.ID)
	b.WriteByte('\n')
	b.WriteString(p.InviteID)
	b.WriteByte('\n')
	b.WriteString(p.OwnerAKeyFingerprint)
	b.WriteByte('\n')
	b.WriteString(p.PeerBKeyFingerprint)
	b.WriteByte('\n')
	b.WriteString(hex.EncodeToString(p.VerificationNonceHash))
	b.WriteByte('\n')
	b.WriteString(strconv.FormatInt(p.ExpiresAt.UTC().Unix(), 10))
	b.WriteByte('\n')
	b.WriteString(string(side))
	return []byte(b.String())
}

// peerAuthMessage is what an active peer signs in response to a connection
// challenge. It binds the peer id and the single-use nonce.
func peerAuthMessage(peerID string, nonce []byte) []byte {
	var b strings.Builder
	b.WriteString(tagPeerAuth)
	b.WriteByte('\n')
	b.WriteString(peerID)
	b.WriteByte('\n')
	b.WriteString(hex.EncodeToString(nonce))
	return []byte(b.String())
}

// Challenge is an issued peer connection challenge.
type Challenge struct {
	PeerID    string
	Nonce     []byte
	ExpiresAt time.Time
}

// challengeStore holds outstanding peer connection challenges. Each nonce is
// single-use (consumed on first successful verify) and time-limited, giving
// anti-replay. It is safe for concurrent use.
type challengeStore struct {
	mu  sync.Mutex
	ttl time.Duration
	// keyed by hex(nonce) so lookup is O(1) and the nonce itself is the secret.
	outstanding map[string]challengeEntry
}

type challengeEntry struct {
	peerID    string
	expiresAt time.Time
}

func newChallengeStore(ttl time.Duration) *challengeStore {
	return &challengeStore{ttl: ttl, outstanding: map[string]challengeEntry{}}
}

func (c *challengeStore) setTTL(ttl time.Duration) {
	if c == nil || ttl <= 0 {
		return
	}
	c.mu.Lock()
	c.ttl = ttl
	c.mu.Unlock()
}

// sweepExpired drops nonces past their expiry. Callers MUST hold c.mu. An
// expired nonce can never pass consume (which fails it closed on expiry), so
// reclaiming it early changes no observable semantics; it only bounds the map
// against abandoned handshakes (a hello issues a nonce the peer never proves),
// which would otherwise leak one entry per attempt forever. Mirrors
// grantStore.sweepExpired. O(n) over the map, run only on issue so the cost is
// amortised O(1) per op.
func (c *challengeStore) sweepExpired(now time.Time) {
	for k, e := range c.outstanding {
		if now.After(e.expiresAt) {
			delete(c.outstanding, k)
		}
	}
}

// issue creates a fresh 256-bit nonce bound to peerID.
func (c *challengeStore) issue(peerID string, now time.Time) (Challenge, error) {
	nonce := make([]byte, 32)
	if _, err := rand.Read(nonce); err != nil {
		return Challenge{}, err
	}
	c.mu.Lock()
	exp := now.Add(c.ttl)
	// Opportunistic GC of abandoned (never-consumed) nonces on normal activity,
	// so no background goroutine is needed. The fresh nonce (exp in the future)
	// is never a sweep target.
	c.sweepExpired(now)
	c.outstanding[hex.EncodeToString(nonce)] = challengeEntry{peerID: peerID, expiresAt: exp}
	c.mu.Unlock()
	return Challenge{PeerID: peerID, Nonce: nonce, ExpiresAt: exp}, nil
}

// consume looks up and removes a nonce. It returns found=false if the nonce is
// unknown (never issued or already used). err is ErrExpired if it was past TTL
// or ErrUnauthorized if it was issued for a different peer. On any outcome the
// nonce is removed so it can never be used twice (anti-replay).
func (c *challengeStore) consume(peerID string, nonce []byte, now time.Time) (bool, error) {
	key := hex.EncodeToString(nonce)
	c.mu.Lock()
	entry, ok := c.outstanding[key]
	if ok {
		delete(c.outstanding, key)
	}
	c.mu.Unlock()
	if !ok {
		return false, nil
	}
	if now.After(entry.expiresAt) {
		return true, domain.ErrExpired
	}
	if subtle.ConstantTimeCompare([]byte(entry.peerID), []byte(peerID)) != 1 {
		return true, domain.ErrUnauthorized
	}
	return true, nil
}

// revokePeer drops any outstanding challenges for a peer (used on revoke so an
// in-flight nonce cannot complete after revocation).
func (c *challengeStore) revokePeer(peerID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, e := range c.outstanding {
		if e.peerID == peerID {
			delete(c.outstanding, k)
		}
	}
}
