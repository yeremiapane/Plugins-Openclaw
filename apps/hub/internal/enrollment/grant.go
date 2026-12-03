package enrollment

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// This file implements the ADR-008 owner intent/grant: a short-lived,
// single-action authorization minted ONLY from a verified owner-origin event
// and bound to (target peer, conversation, request id). The grant token is
// unforgeable by an LLM/peer response because it is an HMAC over a server-only
// secret AND its remaining-action count is tracked server-side, so a captured
// token cannot be minted, extended, or replayed.

// Grant is the issued owner-initiation grant handed back to the caller.
type Grant struct {
	ID             string
	OwnerOrigin    string // opaque owner-origin event id (the human action)
	TargetPeerID   string
	ConversationID string
	RequestID      string
	ExpiresAt      time.Time
	// Token is the opaque bearer value the caller presents to VerifyGrant.
	// It carries no authority on its own beyond the server-side record.
	Token string
}

// grantRecord is the authoritative server-side state for a grant.
type grantRecord struct {
	ID             string
	ownerOrigin    string
	targetPeerID   string
	conversationID string
	requestID      string
	expiresAt      time.Time
	remaining      int // remaining permitted actions; 0 => spent
	mac            []byte
}

// grantStore mints and verifies owner grants. Safe for concurrent use.
type grantStore struct {
	mu      sync.Mutex
	secret  []byte
	ttl     time.Duration
	maxActs int
	records map[string]*grantRecord
}

// MinGrantSecretLen is the minimum accepted server grant-secret length. HMAC
// strength tracks key length; a short secret yields weak, guessable MACs, so a
// too-short secret fails construction rather than silently degrading security.
const MinGrantSecretLen = 32

func newGrantStore(secret []byte, ttl time.Duration, maxActs int) (*grantStore, error) {
	if len(secret) < MinGrantSecretLen {
		return nil, fmt.Errorf("grant secret must be >= %d bytes, got %d: %w", MinGrantSecretLen, len(secret), domain.ErrValidation)
	}
	if maxActs < 1 {
		maxActs = 1
	}
	return &grantStore{
		secret:  append([]byte(nil), secret...),
		ttl:     ttl,
		maxActs: maxActs,
		records: map[string]*grantRecord{},
	}, nil
}

func (g *grantStore) setTTL(ttl time.Duration) {
	if g == nil || ttl <= 0 {
		return
	}
	g.mu.Lock()
	g.ttl = ttl
	g.mu.Unlock()
}

// sweepExpired drops records past their expiry. Callers MUST hold g.mu. Expired
// grants can never verify again, so removing them is safe and bounds the
// in-memory map so expired/spent grants do not accumulate indefinitely.
func (g *grantStore) sweepExpired(now time.Time) {
	for id, rec := range g.records {
		if now.After(rec.expiresAt) {
			delete(g.records, id)
		}
	}
}

// computeMAC derives the unforgeable token body from the server secret and all
// bound fields. Any change to a bound field changes the MAC.
func (g *grantStore) computeMAC(id, ownerOrigin, target, conv, req string, exp time.Time) []byte {
	mac := hmac.New(sha256.New, g.secret)
	// Length-free but newline-delimited; none of these ids contain newlines.
	fmt.Fprintf(mac, "openclaw-superlink:grant:v1\n%s\n%s\n%s\n%s\n%s\n%d",
		id, ownerOrigin, target, conv, req, exp.UTC().Unix())
	return mac.Sum(nil)
}

// issue mints a grant bound to the owner-origin event and target fields. It is
// the ONLY path that creates a grant; nothing else (clarification, peer
// response) may create one.
func (g *grantStore) issue(ownerOrigin, target, conv, req string, now time.Time) (Grant, error) {
	if ownerOrigin == "" || target == "" || conv == "" || req == "" {
		return Grant{}, fmt.Errorf("grant binding fields required: %w", domain.ErrValidation)
	}
	idRaw := make([]byte, 16)
	if _, err := rand.Read(idRaw); err != nil {
		return Grant{}, err
	}
	id := "grant_" + base64.RawURLEncoding.EncodeToString(idRaw)
	g.mu.Lock()
	ttl := g.ttl
	g.mu.Unlock()
	exp := now.Add(ttl)
	mac := g.computeMAC(id, ownerOrigin, target, conv, req, exp)

	rec := &grantRecord{
		ID:             id,
		ownerOrigin:    ownerOrigin,
		targetPeerID:   target,
		conversationID: conv,
		requestID:      req,
		expiresAt:      exp,
		remaining:      g.maxActs,
		mac:            mac,
	}
	g.mu.Lock()
	g.sweepExpired(now)
	g.records[id] = rec
	g.mu.Unlock()

	token := id + "." + base64.RawURLEncoding.EncodeToString(mac)
	return Grant{
		ID:             id,
		OwnerOrigin:    ownerOrigin,
		TargetPeerID:   target,
		ConversationID: conv,
		RequestID:      req,
		ExpiresAt:      exp,
		Token:          token,
	}, nil
}

// verify checks a presented token against the target/conversation/request it
// claims to authorize and, if consume is true, spends one action. It fails
// closed: unknown/forged token, wrong binding, expiry, or exhausted action
// count all return an error and grant nothing.
func (g *grantStore) verify(token, target, conv, req string, now time.Time, consume bool) error {
	id, mac, ok := splitGrantToken(token)
	if !ok {
		return fmt.Errorf("malformed grant token: %w", domain.ErrUnauthorized)
	}
	g.mu.Lock()
	defer g.mu.Unlock()

	rec, ok := g.records[id]
	if !ok {
		return fmt.Errorf("unknown grant: %w", domain.ErrUnauthorized)
	}
	// Recompute the MAC from the authoritative record and constant-time compare
	// against both the stored MAC and the presented one. This rejects any token
	// whose body was forged or whose bound fields were tampered with.
	expect := g.computeMAC(rec.ID, rec.ownerOrigin, rec.targetPeerID, rec.conversationID, rec.requestID, rec.expiresAt)
	if !hmac.Equal(expect, rec.mac) || !hmac.Equal(mac, rec.mac) {
		return fmt.Errorf("grant signature mismatch: %w", domain.ErrUnauthorized)
	}
	if rec.targetPeerID != target || rec.conversationID != conv || rec.requestID != req {
		return fmt.Errorf("grant scope mismatch: %w", domain.ErrUnauthorized)
	}
	if now.After(rec.expiresAt) {
		return fmt.Errorf("grant: %w", domain.ErrExpired)
	}
	// Opportunistic GC: rec is proven live above, so sweeping other expired
	// entries here cannot affect this verification's classification.
	g.sweepExpired(now)
	if rec.remaining <= 0 {
		return fmt.Errorf("grant already spent: %w", domain.ErrUnauthorized)
	}
	if consume {
		rec.remaining--
	}
	return nil
}

func splitGrantToken(token string) (id string, mac []byte, ok bool) {
	i := strings.LastIndexByte(token, '.')
	if i <= 0 || i == len(token)-1 {
		return "", nil, false
	}
	id = token[:i]
	raw, err := base64.RawURLEncoding.DecodeString(token[i+1:])
	if err != nil {
		return "", nil, false
	}
	return id, raw, true
}
