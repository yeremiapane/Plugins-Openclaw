// Package enrollment implements fail-closed invites, mutual pairing, peer
// challenge-response, and owner intent grants without logging secret material.
package enrollment

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// OwnerGuard proves fresh owner presence for a bound privileged action.
type OwnerGuard interface {
	VerifyLiveGuard(ctx context.Context, ownerID string, guardToken string, binding GuardBinding) bool
}

// GuardBinding prevents a proof from crossing actions or targets.
type GuardBinding struct {
	Action    string // e.g. "pairing.approve"
	PairingID string
}

// OwnerKeyring resolves an owner's active Ed25519 key.
type OwnerKeyring interface {
	OwnerPublicKey(ctx context.Context, ownerID string) ([]byte, bool)
}

// Config carries injected enrollment policy.
type Config struct {
	InviteTTL       time.Duration
	PairingTTL      time.Duration
	ChallengeTTL    time.Duration
	GrantTTL        time.Duration
	GrantMaxActions int // >=1; single-action grants use 1
}

func (c Config) withDefaults() Config {
	if c.GrantMaxActions < 1 {
		c.GrantMaxActions = 1
	}
	return c
}

// ConnectionCloser applies revocation to an already-live peer socket.
type ConnectionCloser interface {
	// CloseByPeerID returns false when no live connection exists.
	CloseByPeerID(peerID, reason string) bool
}

// enrollTTL is shared by a Service and the copy returned from WithOwnerAuth.
// The mutex lives on the heap so the copy does not duplicate it.
type enrollTTL struct {
	mu      sync.Mutex
	invite  time.Duration
	pairing time.Duration
}

// Service is the enrollment/auth business layer.
type Service struct {
	store      domain.Store
	clock      domain.Clock
	verifier   Verifier
	guard      OwnerGuard
	keyring    OwnerKeyring
	cfg        Config
	ttls       *enrollTTL
	challenges *challengeStore
	grants     *grantStore
	conns      ConnectionCloser // optional; nil until SetConnectionCloser is called
	blob       *blobSlot        // shared with WithOwnerAuth copies
}

// BlobCleaner deletes attachment bytes after a purge removes their rows.
type BlobCleaner interface {
	Delete(ctx context.Context, key string) error
}

type blobSlot struct{ c BlobCleaner }

// SetBlobCleaner makes PurgePeer delete the peer's attachment blobs. It may be nil.
func (s *Service) SetBlobCleaner(c BlobCleaner) {
	if s == nil || s.blob == nil {
		return
	}
	s.blob.c = c
}

// SetConnectionCloser enables immediate socket revocation; it may be nil in tests.
func (s *Service) SetConnectionCloser(c ConnectionCloser) {
	s.conns = c
}

// NewService rejects grant secrets shorter than MinGrantSecretLen.
func NewService(
	store domain.Store,
	clock domain.Clock,
	verifier Verifier,
	guard OwnerGuard,
	keyring OwnerKeyring,
	grantSecret []byte,
	cfg Config,
) (*Service, error) {
	cfg = cfg.withDefaults()
	grants, err := newGrantStore(grantSecret, cfg.GrantTTL, cfg.GrantMaxActions)
	if err != nil {
		return nil, fmt.Errorf("new enrollment service: %w", err)
	}
	return &Service{
		store:      store,
		clock:      clock,
		verifier:   verifier,
		guard:      guard,
		keyring:    keyring,
		cfg:        cfg,
		ttls:       &enrollTTL{invite: cfg.InviteTTL, pairing: cfg.PairingTTL},
		challenges: newChallengeStore(cfg.ChallengeTTL),
		grants:     grants,
		blob:       &blobSlot{},
	}, nil
}

// SetPolicy replaces invite, pairing, challenge, and grant lifetimes. Copies
// from WithOwnerAuth share the stores, so one call updates both listeners.
func (s *Service) SetPolicy(cfg Config) {
	if s == nil {
		return
	}
	cfg = cfg.withDefaults()
	if s.ttls != nil {
		s.ttls.mu.Lock()
		s.ttls.invite = cfg.InviteTTL
		s.ttls.pairing = cfg.PairingTTL
		s.ttls.mu.Unlock()
	}
	if s.challenges != nil {
		s.challenges.setTTL(cfg.ChallengeTTL)
	}
	if s.grants != nil {
		s.grants.setTTL(cfg.GrantTTL)
	}
}

func (s *Service) inviteTTL() time.Duration {
	if s.ttls == nil {
		return s.cfg.InviteTTL
	}
	s.ttls.mu.Lock()
	defer s.ttls.mu.Unlock()
	return s.ttls.invite
}

func (s *Service) pairingTTL() time.Duration {
	if s.ttls == nil {
		return s.cfg.PairingTTL
	}
	s.ttls.mu.Lock()
	defer s.ttls.mu.Unlock()
	return s.ttls.pairing
}

// WithOwnerAuth returns a Service that verifies owner-guarded actions with a
// different guard and keyring but shares every other piece of state (store,
// challenge and grant stores, connection closer) with s. The admin listener
// uses it so a revoke there invalidates the same challenges the peer WSS path
// consumes.
func (s *Service) WithOwnerAuth(guard OwnerGuard, keyring OwnerKeyring) *Service {
	c := *s
	c.guard = guard
	c.keyring = keyring
	return &c
}

const (
	actionInviteCreated          = "invite_created"
	actionInviteDenied           = "invite_denied"
	actionPairingRequested       = "pairing_requested"
	actionBApprovalVerified      = "b_approval_verified"
	actionAApprovalVerified      = "a_approval_verified"
	actionPairingActivated       = "pairing_activated"
	actionPairingRejected        = "pairing_rejected"
	actionPeerRevoked            = "peer_revoked"
	actionInviteRevoked          = "invite_revoked"
	actionPeerPurged             = "peer_purged"
	actionPeerAuth               = "peer_auth"
	actionGrantIssued            = "grant_issued"
	actionGrantDenied            = "grant_denied"
	actionPeerDescriptionUpdated = "peer_description_updated"
	actionPeerDisplayNameUpdated = "peer_display_name_updated"
	actionPeerTagsUpdated        = "peer_tags_updated"
	actionPeerAutostartSet       = "peer_autostart_set"

	decisionAllow = "allow"
	decisionDeny  = "deny"
)

// Audit reason codes never contain secret material.
const (
	reasonOK                = "ok"
	reasonOwnerUnknown      = "owner_unknown_or_disabled"
	reasonTokenInvalid      = "invite_token_invalid"
	reasonTokenExpired      = "invite_expired"
	reasonTokenUsed         = "invite_already_redeemed"
	reasonTokenRevoked      = "invite_revoked"
	reasonPoPInvalid        = "proof_of_possession_invalid"
	reasonBadKey            = "malformed_public_key"
	reasonPairingState      = "pairing_invalid_state"
	reasonPairingExpired    = "pairing_expired"
	reasonFingerprintMismat = "fingerprint_mismatch"
	reasonSignatureInvalid  = "signature_invalid"
	reasonLiveGuardFailed   = "live_owner_guard_failed"
	reasonNotApproved       = "not_fully_approved"
	reasonPeerNotActive     = "peer_not_active"
	reasonPeerRevoked       = "peer_revoked"
	reasonChallengeUnknown  = "challenge_unknown"
	reasonChallengeExpired  = "challenge_expired"
	reasonGrantScope        = "grant_scope_mismatch"
	reasonGrantExpired      = "grant_expired"
	reasonGrantForged       = "grant_forged_or_unknown"
	reasonGrantSpent        = "grant_already_spent"
)

func (s *Service) audit(ctx context.Context, actorID, action string, targetID *string, decision, reason string, extra map[string]string) {
	meta := map[string]string{"reason": reason}
	for k, v := range extra {
		meta[k] = v
	}
	raw, _ := json.Marshal(meta)
	_ = s.store.Audit().Append(ctx, domain.AuditEvent{
		ID:         domain.NewID(domain.PrefixAudit),
		ActorID:    actorID,
		Action:     action,
		TargetID:   targetID,
		Decision:   decision,
		Metadata:   raw,
		HappenedAt: s.clock.Now(),
	})
}

func ptr(s string) *string { return &s }

// Invite scope permits pairing bootstrap only.
const inviteScope = "pair.readonly"

// MintInvite returns a single-use raw token once and persists only its hash.
func (s *Service) MintInvite(ctx context.Context, ownerID, label string) (rawToken string, inv domain.Invite, err error) {
	now := s.clock.Now()

	owner, gerr := s.store.Owners().GetOwner(ctx, ownerID)
	if gerr != nil || owner.Status != domain.OwnerActive {
		s.audit(ctx, ownerID, actionInviteDenied, nil, decisionDeny, reasonOwnerUnknown, map[string]string{"label": capLabel(label)})
		return "", domain.Invite{}, fmt.Errorf("mint invite: %w", domain.ErrUnauthorized)
	}

	tokenBytes := make([]byte, 32) // 256-bit
	if _, rerr := rand.Read(tokenBytes); rerr != nil {
		return "", domain.Invite{}, fmt.Errorf("mint invite entropy: %w", rerr)
	}
	nonceBytes := make([]byte, 32)
	if _, rerr := rand.Read(nonceBytes); rerr != nil {
		return "", domain.Invite{}, fmt.Errorf("mint invite entropy: %w", rerr)
	}
	raw := base64.RawURLEncoding.EncodeToString(tokenBytes)

	inv = domain.Invite{
		ID:        domain.NewID(domain.PrefixInvite),
		OwnerID:   ownerID,
		Label:     label,
		Scope:     inviteScope,
		TokenHash: hashToken([]byte(raw)),
		NonceHash: hashToken(nonceBytes),
		ExpiresAt: now.Add(s.inviteTTL()),
		CreatedAt: now,
	}
	stored, merr := s.store.Invites().MintInvite(ctx, inv)
	if merr != nil {
		return "", domain.Invite{}, fmt.Errorf("mint invite: %w", merr)
	}

	s.audit(ctx, ownerID, actionInviteCreated, ptr(stored.ID), decisionAllow, reasonOK, map[string]string{"label": capLabel(label), "scope": inviteScope})
	return raw, stored, nil
}

// RedeemResult describes the pending pairing and out-of-band confirmation.
type RedeemResult struct {
	PairingID         string
	PeerID            string
	OwnerAFingerprint string
	PeerBFingerprint  string
	VerificationNonce []byte // raw nonce, returned once for SAS derivation
	SAS               string

	// Fields required to reconstruct B's canonical approval message.
	InviteID              string
	PairingExpiresAt      time.Time
	VerificationNonceHash []byte
	State                 domain.PairingState
}

// RedeemInvite verifies proof-of-possession before atomically consuming an invite.
func (s *Service) RedeemInvite(ctx context.Context, rawToken string, peerPublicKey, proofOfPossession []byte) (RedeemResult, error) {
	now := s.clock.Now()
	tokenHash := hashToken([]byte(rawToken))

	if len(peerPublicKey) != 32 {
		s.audit(ctx, "peer:unknown", actionPairingRequested, nil, decisionDeny, reasonBadKey, nil)
		return RedeemResult{}, fmt.Errorf("redeem: %w", domain.ErrValidation)
	}
	// Verify possession before consuming the single-use token.
	if !s.verifier.Verify(peerPublicKey, popMessage(tokenHash, peerPublicKey), proofOfPossession) {
		s.audit(ctx, "peer:"+Fingerprint(peerPublicKey), actionPairingRequested, nil, decisionDeny, reasonPoPInvalid, nil)
		return RedeemResult{}, fmt.Errorf("redeem proof-of-possession: %w", domain.ErrUnauthorized)
	}

	inv, rerr := s.store.Invites().RedeemInviteAtomic(ctx, tokenHash, now)
	if rerr != nil {
		reason := reasonTokenInvalid
		switch {
		case isErr(rerr, domain.ErrExpired):
			reason = reasonTokenExpired
		case isErr(rerr, domain.ErrConflict):
			reason = reasonTokenUsed
		case isErr(rerr, domain.ErrRevoked):
			reason = reasonTokenRevoked
		}
		s.audit(ctx, "peer:"+Fingerprint(peerPublicKey), actionPairingRequested, nil, decisionDeny, reason, nil)
		return RedeemResult{}, fmt.Errorf("redeem invite: %w", rerr)
	}

	ownerPub, ok := s.keyring.OwnerPublicKey(ctx, inv.OwnerID)
	if !ok {
		s.audit(ctx, inv.OwnerID, actionPairingRequested, ptr(inv.ID), decisionDeny, reasonOwnerUnknown, nil)
		return RedeemResult{}, fmt.Errorf("redeem: owner key: %w", domain.ErrUnauthorized)
	}

	nonce := make([]byte, 32)
	if _, nerr := rand.Read(nonce); nerr != nil {
		return RedeemResult{}, fmt.Errorf("redeem nonce: %w", nerr)
	}

	aFP := Fingerprint(ownerPub)
	bFP := Fingerprint(peerPublicKey)

	peer := domain.Peer{
		ID:        domain.NewID(domain.PrefixPeer),
		OwnerID:   inv.OwnerID,
		Label:     inv.Label,
		PublicKey: append([]byte(nil), peerPublicKey...),
		Status:    domain.PeerPendingB,
		CreatedAt: now,
	}
	if _, cerr := s.store.Peers().CreatePeer(ctx, peer); cerr != nil {
		return RedeemResult{}, fmt.Errorf("redeem create peer: %w", cerr)
	}

	pairing := domain.Pairing{
		ID:                    domain.NewID(domain.PrefixPairing),
		InviteID:              inv.ID,
		OwnerID:               inv.OwnerID,
		ProposedPeerID:        peer.ID,
		State:                 domain.PairingJoinRequested,
		OwnerAKeyFingerprint:  aFP,
		PeerBKeyFingerprint:   bFP,
		VerificationNonceHash: hashToken(nonce),
		ExpiresAt:             now.Add(s.pairingTTL()),
		CreatedAt:             now,
	}
	if _, cerr := s.store.Pairings().CreatePairing(ctx, pairing); cerr != nil {
		return RedeemResult{}, fmt.Errorf("redeem create pairing: %w", cerr)
	}

	s.audit(ctx, "peer:"+bFP, actionPairingRequested, ptr(pairing.ID), decisionAllow, reasonOK,
		map[string]string{"ownerAFingerprint": aFP, "peerBFingerprint": bFP, "peerId": peer.ID})

	return RedeemResult{
		PairingID:             pairing.ID,
		PeerID:                peer.ID,
		OwnerAFingerprint:     aFP,
		PeerBFingerprint:      bFP,
		VerificationNonce:     nonce,
		SAS:                   DeriveSAS(ownerPub, peerPublicKey, nonce),
		InviteID:              pairing.InviteID,
		PairingExpiresAt:      pairing.ExpiresAt,
		VerificationNonceHash: pairing.VerificationNonceHash,
		State:                 pairing.State,
	}, nil
}

// ApproveLocalB verifies B's signed, out-of-band fingerprint approval.
func (s *Service) ApproveLocalB(ctx context.Context, pairingID, expectedAFingerprint string, bSignature []byte) error {
	now := s.clock.Now()
	p, err := s.store.Pairings().GetPairing(ctx, pairingID)
	if err != nil {
		return fmt.Errorf("approve-local: %w", err)
	}
	actor := "peer:" + p.PeerBKeyFingerprint

	if reason, ok := s.pairingApprovable(p, now); !ok {
		s.audit(ctx, actor, actionBApprovalVerified, ptr(pairingID), decisionDeny, reason, nil)
		return fmt.Errorf("approve-local: %w", stateErr(reason))
	}
	if expectedAFingerprint != p.OwnerAKeyFingerprint {
		s.audit(ctx, actor, actionBApprovalVerified, ptr(pairingID), decisionDeny, reasonFingerprintMismat, nil)
		return fmt.Errorf("approve-local fingerprint: %w", domain.ErrUnauthorized)
	}

	peer, err := s.store.Peers().GetPeer(ctx, p.ProposedPeerID)
	if err != nil {
		return fmt.Errorf("approve-local peer: %w", err)
	}
	if peer.Status != domain.PeerPendingB && peer.Status != domain.PeerPendingA {
		s.audit(ctx, actor, actionBApprovalVerified, ptr(pairingID), decisionDeny, reasonPairingState, nil)
		return fmt.Errorf("approve-local peer status: %w", domain.ErrInvalidState)
	}
	if !s.verifier.Verify(peer.PublicKey, approvalMessage(p, domain.ActorOwnerB), bSignature) {
		s.audit(ctx, actor, actionBApprovalVerified, ptr(pairingID), decisionDeny, reasonSignatureInvalid, nil)
		return fmt.Errorf("approve-local signature: %w", domain.ErrUnauthorized)
	}

	appr := domain.PairingApproval{
		ID:                   domain.NewID(domain.PrefixApproval),
		PairingID:            pairingID,
		InviteID:             p.InviteID,
		PeerID:               p.ProposedPeerID,
		ActorSide:            domain.ActorOwnerB,
		PublicKeyFingerprint: p.PeerBKeyFingerprint,
		SignedChallenge:      append([]byte(nil), bSignature...),
		ApprovedAt:           now,
	}
	if err := s.store.Pairings().RecordApproval(ctx, appr); err != nil {
		s.audit(ctx, actor, actionBApprovalVerified, ptr(pairingID), decisionDeny, reasonPairingState, nil)
		return fmt.Errorf("approve-local record: %w", err)
	}
	if err := s.store.Peers().UpdatePeerStatus(ctx, p.ProposedPeerID, domain.PeerPendingA); err != nil {
		s.audit(ctx, actor, actionBApprovalVerified, ptr(pairingID), decisionDeny, reasonPairingState, nil)
		return fmt.Errorf("approve-local status: %w", err)
	}

	s.audit(ctx, actor, actionBApprovalVerified, ptr(pairingID), decisionAllow, reasonOK,
		map[string]string{"ownerAFingerprint": p.OwnerAKeyFingerprint, "peerBFingerprint": p.PeerBKeyFingerprint})
	return nil
}

// ActivateResult is returned when a pairing is activated.
type ActivateResult struct {
	Peer       domain.Peer
	Credential PeerCredential
}

// PeerCredential captures a newly active peer's allowed message kinds.
type PeerCredential struct {
	PeerID       string
	Scope        string
	AllowedKinds []string
	IssuedAt     time.Time
}

// ApproveOwnerA verifies live, signed owner approval and atomically activates both sides.
func (s *Service) ApproveOwnerA(ctx context.Context, pairingID, expectedBFingerprint, ownerLiveGuardToken string, aSignature []byte) (ActivateResult, error) {
	now := s.clock.Now()
	p, err := s.store.Pairings().GetPairing(ctx, pairingID)
	if err != nil {
		return ActivateResult{}, fmt.Errorf("approve-owner: %w", err)
	}
	actor := p.OwnerID

	if reason, ok := s.pairingApprovable(p, now); !ok {
		s.audit(ctx, actor, actionAApprovalVerified, ptr(pairingID), decisionDeny, reason, nil)
		return ActivateResult{}, fmt.Errorf("approve-owner: %w", stateErr(reason))
	}
	// B must approve first; otherwise A's unique approval could strand the retry.
	if p.State != domain.PairingPendingAApproval {
		s.audit(ctx, actor, actionAApprovalVerified, ptr(pairingID), decisionDeny, reasonPairingState, nil)
		return ActivateResult{}, fmt.Errorf("approve-owner: owner A must approve after peer B (state=%s): %w", p.State, domain.ErrInvalidState)
	}
	if expectedBFingerprint != p.PeerBKeyFingerprint {
		s.audit(ctx, actor, actionAApprovalVerified, ptr(pairingID), decisionDeny, reasonFingerprintMismat, nil)
		return ActivateResult{}, fmt.Errorf("approve-owner fingerprint: %w", domain.ErrUnauthorized)
	}

	// Identity alone is insufficient for final approval.
	if s.guard == nil || !s.guard.VerifyLiveGuard(ctx, actor, ownerLiveGuardToken, GuardBinding{Action: "pairing.approve", PairingID: pairingID}) {
		s.audit(ctx, actor, actionAApprovalVerified, ptr(pairingID), decisionDeny, reasonLiveGuardFailed, nil)
		return ActivateResult{}, fmt.Errorf("approve-owner live guard: %w", domain.ErrUnauthorized)
	}

	ownerPub, ok := s.keyring.OwnerPublicKey(ctx, actor)
	if !ok || !s.verifier.Verify(ownerPub, approvalMessage(p, domain.ActorOwnerA), aSignature) {
		s.audit(ctx, actor, actionAApprovalVerified, ptr(pairingID), decisionDeny, reasonSignatureInvalid, nil)
		return ActivateResult{}, fmt.Errorf("approve-owner signature: %w", domain.ErrUnauthorized)
	}

	appr := domain.PairingApproval{
		ID:                   domain.NewID(domain.PrefixApproval),
		PairingID:            pairingID,
		InviteID:             p.InviteID,
		PeerID:               p.ProposedPeerID,
		ActorSide:            domain.ActorOwnerA,
		PublicKeyFingerprint: p.OwnerAKeyFingerprint,
		SignedChallenge:      append([]byte(nil), aSignature...),
		ApprovedAt:           now,
	}
	if err := s.store.Pairings().RecordApproval(ctx, appr); err != nil {
		s.audit(ctx, actor, actionAApprovalVerified, ptr(pairingID), decisionDeny, reasonPairingState, nil)
		return ActivateResult{}, fmt.Errorf("approve-owner record: %w", err)
	}
	s.audit(ctx, actor, actionAApprovalVerified, ptr(pairingID), decisionAllow, reasonOK,
		map[string]string{"ownerAFingerprint": p.OwnerAKeyFingerprint, "peerBFingerprint": p.PeerBKeyFingerprint})

	peer, aerr := s.store.Pairings().ActivateIfBothApproved(ctx, pairingID, now)
	if aerr != nil {
		reason := reasonNotApproved
		if !isErr(aerr, domain.ErrNotApproved) {
			reason = reasonPairingState
		}
		s.audit(ctx, actor, actionPairingActivated, ptr(pairingID), decisionDeny, reason, nil)
		return ActivateResult{}, fmt.Errorf("approve-owner activate: %w", aerr)
	}

	cred := PeerCredential{
		PeerID:       peer.ID,
		Scope:        "peer.answer",
		AllowedKinds: []string{"ANSWER", "CLARIFICATION_REQUEST", "ACK", "HEARTBEAT"},
		IssuedAt:     now,
	}
	s.audit(ctx, actor, actionPairingActivated, ptr(pairingID), decisionAllow, reasonOK,
		map[string]string{"peerId": peer.ID, "scope": cred.Scope})
	return ActivateResult{Peer: peer, Credential: cred}, nil
}

// RejectPairing cancels a pending pairing and rejects its proposed peer.
func (s *Service) RejectPairing(ctx context.Context, pairingID string, actor domain.ActorSide, reason string) error {
	now := s.clock.Now()
	p, err := s.store.Pairings().GetPairing(ctx, pairingID)
	if err != nil {
		return fmt.Errorf("reject: %w", err)
	}
	if err := s.store.Pairings().RejectPairing(ctx, pairingID, now); err != nil {
		return fmt.Errorf("reject: %w", err)
	}
	_ = s.store.Peers().UpdatePeerStatus(ctx, p.ProposedPeerID, domain.PeerRejected)
	s.challenges.revokePeer(p.ProposedPeerID)
	s.audit(ctx, string(actor), actionPairingRejected, ptr(pairingID), decisionAllow, safeReason(reason),
		map[string]string{"peerId": p.ProposedPeerID})
	return nil
}

// RevokeInvite cancels a pending invite owned by ownerID.
func (s *Service) RevokeInvite(ctx context.Context, ownerID, inviteID, reason string) error {
	inv, err := s.store.Invites().GetInvite(ctx, inviteID)
	if err != nil {
		return fmt.Errorf("revoke invite: %w", err)
	}
	if inv.OwnerID != ownerID {
		return fmt.Errorf("revoke invite: %w", domain.ErrNotFound)
	}
	if err := s.store.Invites().RevokeInvite(ctx, inviteID, s.clock.Now()); err != nil {
		return fmt.Errorf("revoke invite: %w", err)
	}
	s.audit(ctx, ownerID, actionInviteRevoked, ptr(inviteID), decisionAllow, safeReason(reason), nil)
	return nil
}

// PurgePeer permanently deletes a revoked peer owned by ownerID. The audit
// trail is kept and gains a peer_purged event, so the removal stays accountable.
func (s *Service) PurgePeer(ctx context.Context, ownerID, peerID, reason string) error {
	peer, err := s.store.Peers().GetPeer(ctx, peerID)
	if err != nil {
		return fmt.Errorf("purge peer: %w", err)
	}
	if peer.OwnerID != ownerID {
		return fmt.Errorf("purge peer: %w", domain.ErrNotFound)
	}
	keys, err := s.store.Attachments().ListPeerBlobKeys(ctx, peerID)
	if err != nil {
		return fmt.Errorf("purge peer: %w", err)
	}
	if err := s.store.Peers().PurgeRevokedPeer(ctx, peerID); err != nil {
		s.audit(ctx, ownerID, actionPeerPurged, ptr(peerID), decisionDeny, safeReason(reason), nil)
		return fmt.Errorf("purge peer: %w", err)
	}
	if s.blob != nil && s.blob.c != nil {
		for _, key := range keys {
			_ = s.blob.c.Delete(ctx, key)
		}
	}
	s.audit(ctx, ownerID, actionPeerPurged, ptr(peerID), decisionAllow, safeReason(reason), nil)
	return nil
}

// RevokePeer revokes credentials, challenges, and any live connection.
func (s *Service) RevokePeer(ctx context.Context, peerID string, actor domain.ActorSide, reason string) error {
	now := s.clock.Now()
	if _, err := s.store.Peers().GetPeer(ctx, peerID); err != nil {
		return fmt.Errorf("revoke: %w", err)
	}
	if err := s.store.Peers().RevokePeer(ctx, peerID, now); err != nil {
		return fmt.Errorf("revoke: %w", err)
	}
	s.challenges.revokePeer(peerID)
	if s.conns != nil {
		// Durable revocation remains authoritative when no socket is live.
		s.conns.CloseByPeerID(peerID, "peer revoked")
	}
	s.audit(ctx, string(actor), actionPeerRevoked, ptr(peerID), decisionAllow, safeReason(reason), nil)
	return nil
}

// UpdatePeerDescription updates owner-authored routing metadata.
func (s *Service) UpdatePeerDescription(ctx context.Context, peerID, description string) (domain.Peer, error) {
	peer, err := s.store.Peers().GetPeer(ctx, peerID)
	if err != nil {
		return domain.Peer{}, fmt.Errorf("update peer description: %w", err)
	}

	var desc *string
	if strings.TrimSpace(description) != "" {
		desc = &description
	}
	if err := s.store.Peers().UpdatePeerDescription(ctx, peerID, desc); err != nil {
		return domain.Peer{}, fmt.Errorf("update peer description: %w", err)
	}
	peer.Description = desc

	s.audit(ctx, peer.OwnerID, actionPeerDescriptionUpdated, ptr(peerID), decisionAllow, reasonOK,
		map[string]string{"description": capLabel(description)})
	return peer, nil
}

// UpdatePeerDisplayName sets the owner-authored display name (blank clears).
func (s *Service) UpdatePeerDisplayName(ctx context.Context, peerID, name string) (domain.Peer, error) {
	peer, err := s.store.Peers().GetPeer(ctx, peerID)
	if err != nil {
		return domain.Peer{}, fmt.Errorf("update peer display name: %w", err)
	}
	var v *string
	if strings.TrimSpace(name) != "" {
		v = &name
	}
	if err := s.store.Peers().UpdatePeerDisplayName(ctx, peerID, v); err != nil {
		return domain.Peer{}, fmt.Errorf("update peer display name: %w", err)
	}
	peer.DisplayName = v
	s.audit(ctx, peer.OwnerID, actionPeerDisplayNameUpdated, ptr(peerID), decisionAllow, reasonOK,
		map[string]string{"displayName": capLabel(name)})
	return peer, nil
}

// SetPeerServiceState stores what the peer itself reported about its OS service.
func (s *Service) SetPeerServiceState(ctx context.Context, peerID, state string) error {
	if err := s.store.Peers().SetPeerServiceState(ctx, peerID, state); err != nil {
		return fmt.Errorf("set peer service state: %w", err)
	}
	return nil
}

// SetPeerAutostart switches the peer's autostart service on or off.
func (s *Service) SetPeerAutostart(ctx context.Context, peerID string, on bool) (domain.Peer, error) {
	peer, err := s.store.Peers().GetPeer(ctx, peerID)
	if err != nil {
		return domain.Peer{}, fmt.Errorf("set peer autostart: %w", err)
	}
	if err := s.store.Peers().SetPeerAutostart(ctx, peerID, on); err != nil {
		return domain.Peer{}, fmt.Errorf("set peer autostart: %w", err)
	}
	peer.AutostartOff = !on
	state := "off"
	if on {
		state = "on"
	}
	s.audit(ctx, peer.OwnerID, actionPeerAutostartSet, ptr(peerID), decisionAllow, reasonOK, map[string]string{"autostart": state})
	return peer, nil
}

// UpdatePeerTags replaces the owner-authored tags. The caller validates them.
func (s *Service) UpdatePeerTags(ctx context.Context, peerID string, tags []string) (domain.Peer, error) {
	peer, err := s.store.Peers().GetPeer(ctx, peerID)
	if err != nil {
		return domain.Peer{}, fmt.Errorf("update peer tags: %w", err)
	}
	if err := s.store.Peers().UpdatePeerTags(ctx, peerID, tags); err != nil {
		return domain.Peer{}, fmt.Errorf("update peer tags: %w", err)
	}
	peer.Tags = append([]string(nil), tags...)
	s.audit(ctx, peer.OwnerID, actionPeerTagsUpdated, ptr(peerID), decisionAllow, reasonOK,
		map[string]string{"tags": capLabel(strings.Join(tags, ","))})
	return peer, nil
}

// IssueChallenge returns a single-use nonce only for active peers.
func (s *Service) IssueChallenge(ctx context.Context, peerID string) (Challenge, error) {
	now := s.clock.Now()
	peer, err := s.store.Peers().GetPeer(ctx, peerID)
	if err != nil {
		return Challenge{}, fmt.Errorf("challenge: %w", err)
	}
	if peer.Status == domain.PeerRevoked || peer.RevokedAt != nil {
		s.audit(ctx, "peer:"+peerID, actionPeerAuth, ptr(peerID), decisionDeny, reasonPeerRevoked, nil)
		return Challenge{}, fmt.Errorf("challenge: %w", domain.ErrRevoked)
	}
	if peer.Status != domain.PeerActive && peer.Status != domain.PeerOffline {
		s.audit(ctx, "peer:"+peerID, actionPeerAuth, ptr(peerID), decisionDeny, reasonPeerNotActive, nil)
		return Challenge{}, fmt.Errorf("challenge: %w", domain.ErrInvalidState)
	}
	ch, err := s.challenges.issue(peerID, now)
	if err != nil {
		return Challenge{}, fmt.Errorf("challenge: %w", err)
	}
	return ch, nil
}

// VerifyChallengeResponse consumes the nonce and verifies the peer remains active.
func (s *Service) VerifyChallengeResponse(ctx context.Context, peerID string, nonce, signature []byte) error {
	now := s.clock.Now()
	actor := "peer:" + peerID

	found, cerr := s.challenges.consume(peerID, nonce, now)
	if !found {
		s.audit(ctx, actor, actionPeerAuth, ptr(peerID), decisionDeny, reasonChallengeUnknown, nil)
		return fmt.Errorf("verify challenge: %w", domain.ErrUnauthorized)
	}
	if cerr != nil {
		reason := reasonChallengeUnknown
		if isErr(cerr, domain.ErrExpired) {
			reason = reasonChallengeExpired
		}
		s.audit(ctx, actor, actionPeerAuth, ptr(peerID), decisionDeny, reason, nil)
		return fmt.Errorf("verify challenge: %w", cerr)
	}

	peer, err := s.store.Peers().GetPeer(ctx, peerID)
	if err != nil {
		return fmt.Errorf("verify challenge: %w", err)
	}
	if peer.Status == domain.PeerRevoked || peer.RevokedAt != nil {
		s.audit(ctx, actor, actionPeerAuth, ptr(peerID), decisionDeny, reasonPeerRevoked, nil)
		return fmt.Errorf("verify challenge: %w", domain.ErrRevoked)
	}
	if peer.Status != domain.PeerActive && peer.Status != domain.PeerOffline {
		s.audit(ctx, actor, actionPeerAuth, ptr(peerID), decisionDeny, reasonPeerNotActive, nil)
		return fmt.Errorf("verify challenge: %w", domain.ErrInvalidState)
	}
	if !s.verifier.Verify(peer.PublicKey, peerAuthMessage(peerID, nonce), signature) {
		s.audit(ctx, actor, actionPeerAuth, ptr(peerID), decisionDeny, reasonSignatureInvalid, nil)
		return fmt.Errorf("verify challenge: %w", domain.ErrUnauthorized)
	}

	_ = s.store.Peers().SetLastSeen(ctx, peerID, now)
	s.audit(ctx, actor, actionPeerAuth, ptr(peerID), decisionAllow, reasonOK, nil)
	return nil
}

// IssueInitiationGrant binds a short-lived grant to one owner-origin request.
func (s *Service) IssueInitiationGrant(ctx context.Context, ownerOriginEvent, targetPeerID, conversationID, requestID string) (Grant, error) {
	now := s.clock.Now()
	g, err := s.grants.issue(ownerOriginEvent, targetPeerID, conversationID, requestID, now)
	if err != nil {
		s.audit(ctx, "owner-origin:"+ownerOriginEvent, actionGrantDenied, ptr(targetPeerID), decisionDeny, reasonGrantScope,
			map[string]string{"conversationId": conversationID, "requestId": requestID})
		return Grant{}, fmt.Errorf("issue grant: %w", err)
	}
	s.audit(ctx, "owner-origin:"+ownerOriginEvent, actionGrantIssued, ptr(targetPeerID), decisionAllow, reasonOK,
		map[string]string{"grantId": g.ID, "conversationId": conversationID, "requestId": requestID})
	return g, nil
}

// VerifyGrant validates scope and spends one initiation action.
func (s *Service) VerifyGrant(ctx context.Context, token, targetPeerID, conversationID, requestID string) error {
	return s.verifyGrant(ctx, token, targetPeerID, conversationID, requestID, true)
}

// VerifyGrantForClarification validates an existing grant without minting or spending.
func (s *Service) VerifyGrantForClarification(ctx context.Context, token, targetPeerID, conversationID, requestID string) error {
	return s.verifyGrant(ctx, token, targetPeerID, conversationID, requestID, false)
}

func (s *Service) verifyGrant(ctx context.Context, token, targetPeerID, conversationID, requestID string, consume bool) error {
	now := s.clock.Now()
	err := s.grants.verify(token, targetPeerID, conversationID, requestID, now, consume)
	if err != nil {
		reason := reasonGrantForged
		switch {
		case isErr(err, domain.ErrExpired):
			reason = reasonGrantExpired
		case isErr(err, domain.ErrUnauthorized):
			// Keep scope, spent, and forged failures indistinguishable.
			reason = reasonGrantScope
		}
		s.audit(ctx, "grant", actionGrantDenied, ptr(targetPeerID), decisionDeny, reason,
			map[string]string{"conversationId": conversationID, "requestId": requestID})
		return fmt.Errorf("verify grant: %w", err)
	}
	return nil
}

// pairingApprovable returns a non-secret denial reason.
func (s *Service) pairingApprovable(p domain.Pairing, now time.Time) (string, bool) {
	switch p.State {
	case domain.PairingRejected, domain.PairingRevoked, domain.PairingExpired, domain.PairingActive:
		return reasonPairingState, false
	}
	if !p.ExpiresAt.IsZero() && now.After(p.ExpiresAt) {
		return reasonPairingExpired, false
	}
	return reasonOK, true
}

func stateErr(reason string) error {
	if reason == reasonPairingExpired {
		return domain.ErrExpired
	}
	return domain.ErrInvalidState
}

// capLabel keeps operator text out of immutable audit records.
func capLabel(label string) string {
	if strings.TrimSpace(label) == "" {
		return "unspecified"
	}
	return "provided"
}

// safeReason maps caller-supplied free text to a stable non-secret audit label.
func safeReason(reason string) string {
	if strings.TrimSpace(reason) == "" {
		return "unspecified"
	}
	return "operator_supplied"
}

func isErr(err, target error) bool { return errors.Is(err, target) }
