package auth

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
)

// Peer REST auth reuses the enrolled Ed25519 key over a canonical request and
// shares the durable nonce store so malformed, stale, or replayed proofs fail closed.

// peerAuthTag domain-separates peer REST signatures.
const peerAuthTag = "openclaw-superlink:peer-attachment-auth:v1"

// Exported proof headers let API handlers select the auth scheme.
const (
	HeaderPeerID        = "X-SuperLink-Peer-Id"
	HeaderPeerTimestamp = "X-SuperLink-Timestamp"
	HeaderPeerSignature = "X-SuperLink-Signature"
)

// maxPeerClockSkew tolerates a small amount of client clock lead, matching
// the live-guard's tolerance (see liveguard.go).
const maxPeerClockSkew = 30 * time.Second

// peerJSONBodyCap is the body a non-upload peer route may buffer before the signature check.
const peerJSONBodyCap int64 = 1 << 20

// ErrPeerUnauthenticated intentionally collapses all proof failures.
var ErrPeerUnauthenticated = errors.New("auth: peer unauthenticated")

// peerIDPattern rejects malformed IDs before signature or nonce processing.
var peerIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// peerAuthPeerStore is the minimal peer lookup surface.
type peerAuthPeerStore interface {
	GetPeer(ctx context.Context, id string) (domain.Peer, error)
}

// PeerAuthMessage returns the canonical request-bound signing payload.
// rawQuery is the undecoded query string (no leading "?"), so a parameter such
// as runtime cannot be swapped after the signature is made.
func PeerAuthMessage(peerID, method, path, rawQuery string, bodySHA256 []byte, timestamp int64) []byte {
	var b strings.Builder
	b.WriteString(peerAuthTag)
	b.WriteByte('\n')
	b.WriteString(peerID)
	b.WriteByte('\n')
	b.WriteString(method)
	b.WriteByte('\n')
	b.WriteString(path)
	b.WriteByte('\n')
	b.WriteString(rawQuery)
	b.WriteByte('\n')
	b.WriteString(hex.EncodeToString(bodySHA256))
	b.WriteByte('\n')
	b.WriteString(strconv.FormatInt(timestamp, 10))
	return []byte(b.String())
}

// PeerAuthenticator verifies headers and restores the bounded, body-bound payload.
type PeerAuthenticator struct {
	peers        peerAuthPeerStore
	nonces       guardNonceStore
	verifier     enrollment.Verifier
	clock        domain.Clock
	ttl          time.Duration
	maxBodyBytes int64
}

// NewPeerAuthenticator clamps invalid freshness and body limits to safe defaults.
func NewPeerAuthenticator(peers domain.PeerRepo, nonces domain.GuardNonceRepo, verifier enrollment.Verifier, clock domain.Clock, ttl time.Duration, maxBodyBytes int64) *PeerAuthenticator {
	if ttl <= 0 {
		ttl = 2 * time.Minute
	}
	if maxBodyBytes <= 0 {
		maxBodyBytes = 1 << 20 // 1 MiB
	}
	return &PeerAuthenticator{
		peers:        peers,
		nonces:       nonces,
		verifier:     verifier,
		clock:        clock,
		ttl:          ttl,
		maxBodyBytes: maxBodyBytes,
	}
}

// Authenticate verifies the request and restores its exact buffered body.
func (a *PeerAuthenticator) Authenticate(r *http.Request) (string, error) {
	if a == nil {
		return "", ErrPeerUnauthenticated
	}

	peerID := strings.TrimSpace(r.Header.Get(HeaderPeerID))
	if !peerIDPattern.MatchString(peerID) {
		return "", ErrPeerUnauthenticated
	}
	tsRaw := strings.TrimSpace(r.Header.Get(HeaderPeerTimestamp))
	ts, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		return "", ErrPeerUnauthenticated
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(r.Header.Get(HeaderPeerSignature)))
	if err != nil {
		return "", ErrPeerUnauthenticated
	}

	now := a.clock.Now()
	issued := time.Unix(ts, 0).UTC()
	if issued.After(now.Add(maxPeerClockSkew)) {
		return "", ErrPeerUnauthenticated // stamped too far in the future
	}
	if now.Sub(issued) > a.ttl {
		return "", ErrPeerUnauthenticated // outside the freshness window
	}

	// Reject an unknown or inactive peer before buffering the body.
	peer, err := a.peers.GetPeer(r.Context(), peerID)
	if err != nil || !peerAuthorized(peer.Status) {
		return "", ErrPeerUnauthenticated
	}

	// Uploads may be as large as the attachment cap. Every other peer route is JSON.
	limit := a.maxBodyBytes
	if !strings.Contains(r.URL.Path, "/attachments") && !strings.Contains(r.URL.Path, "/skill-packages") && limit > peerJSONBodyCap {
		limit = peerJSONBodyCap
	}
	if cl := strings.TrimSpace(r.Header.Get("Content-Length")); cl != "" {
		n, convErr := strconv.ParseInt(cl, 10, 64)
		if convErr != nil || n < 0 || n > limit {
			return "", ErrPeerUnauthenticated
		}
	}
	// Bound the full read required by the body-bound signature.
	reqBody := r.Body
	if reqBody == nil {
		reqBody = http.NoBody
	}
	limited := io.LimitReader(reqBody, limit+1)
	body, err := io.ReadAll(limited)
	if err != nil {
		return "", ErrPeerUnauthenticated
	}
	if int64(len(body)) > limit {
		return "", ErrPeerUnauthenticated
	}
	r.Body = io.NopCloser(bytes.NewReader(body))

	sum := sha256.Sum256(body)
	if strings.ContainsAny(r.URL.RawQuery, "\r\n") {
		return "", ErrPeerUnauthenticated
	}
	msg := PeerAuthMessage(peerID, r.Method, r.URL.Path, r.URL.RawQuery, sum[:], ts)
	if !a.verifier.Verify(peer.PublicKey, msg, sig) {
		return "", ErrPeerUnauthenticated
	}

	// Derive replay identity from the verified deterministic signature.
	nonceKey := "peer-attachment|" + peerID + "|" + hex.EncodeToString(hashSum(sig))
	consumed, err := a.nonces.ConsumeGuardNonce(r.Context(), nonceKey, now, issued.Add(a.ttl))
	if err != nil || !consumed {
		return "", ErrPeerUnauthenticated
	}

	return peerID, nil
}

// peerAuthorized permits enrolled peers whether active or temporarily offline.
func peerAuthorized(status domain.PeerStatus) bool {
	switch status {
	case domain.PeerActive, domain.PeerOffline:
		return true
	default:
		return false
	}
}

func hashSum(b []byte) []byte {
	sum := sha256.Sum256(b)
	return sum[:]
}

var _ peerAuthPeerStore = (domain.PeerRepo)(nil)
