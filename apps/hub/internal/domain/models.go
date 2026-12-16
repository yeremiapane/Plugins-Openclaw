package domain

import (
	"encoding/json"
	"time"
)

// Models mirror the PostgreSQL schema. Raw secret material must never be logged.

// Owner is the single Super-User controlling the Hub (single-owner MVP).
type Owner struct {
	ID        string      `json:"id"`
	Name      string      `json:"name"`
	Status    OwnerStatus `json:"status"`
	CreatedAt time.Time   `json:"createdAt"`
}

// OwnerKey persists rotatable Ed25519 keys and fingerprint history. At most one
// key per owner is active; PublicKey must never be logged.
type OwnerKey struct {
	ID             string     `json:"id"`
	OwnerID        string     `json:"ownerId"`
	PublicKey      []byte     `json:"-"` // never serialised
	KeyFingerprint string     `json:"keyFingerprint"`
	Active         bool       `json:"active"`
	CreatedAt      time.Time  `json:"createdAt"`
	RetiredAt      *time.Time `json:"retiredAt,omitempty"`
}

// Invite is a single-use, TTL-bound enrollment token minted by the owner.
// Only the SHA-256 hash of the raw token is stored, never the token itself.
type Invite struct {
	ID         string     `json:"id"`
	OwnerID    string     `json:"ownerId"`
	Label      string     `json:"label"`
	Scope      string     `json:"scope"`
	TokenHash  []byte     `json:"-"` // never serialised
	NonceHash  []byte     `json:"-"` // never serialised
	ExpiresAt  time.Time  `json:"expiresAt"`
	RedeemedAt *time.Time `json:"redeemedAt,omitempty"`
	RevokedAt  *time.Time `json:"revokedAt,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
}

// State derives the invite lifecycle at time now.
func (i Invite) State(now time.Time) InviteState {
	switch {
	case i.RevokedAt != nil:
		return InviteRevoked
	case i.RedeemedAt != nil:
		return InviteRedeemed
	case !i.ExpiresAt.IsZero() && now.After(i.ExpiresAt):
		return InviteExpired
	default:
		return InvitePending
	}
}

// Peer is an enrolled external OpenClaw. public_key is the registered Ed25519
// key; status follows the pairing/connection lifecycle.
type Peer struct {
	ID        string     `json:"id"`
	OwnerID   string     `json:"ownerId"`
	Label     string     `json:"label"`
	PublicKey []byte     `json:"-"` // never serialised
	Status    PeerStatus `json:"status"`
	// Description is owner-authored free text (e.g. "paham database") used by
	// the owner's agent to route a topic to the right peer without the owner
	// having to say the peer's exact label. nil means unset; the peer itself
	// never writes this field (see enrollment.Service.UpdatePeerDescription).
	Description *string `json:"description,omitempty"`
	// DisplayName and Tags are owner-authored too (the peer's own Label is
	// self-asserted). nil/empty means unset.
	DisplayName *string  `json:"displayName,omitempty"`
	Tags        []string `json:"tags,omitempty"`
	// AutostartOff is the owner's switch for the peer's OS service; the zero
	// value (false) means autostart is ON, which is the default.
	AutostartOff bool `json:"autostartOff,omitempty"`
	// ServiceState is what the peer itself last reported about its OS service.
	ServiceState string     `json:"serviceState,omitempty"`
	RevokedAt    *time.Time `json:"revokedAt,omitempty"`
	LastSeenAt   *time.Time `json:"lastSeenAt,omitempty"`
	CreatedAt    time.Time  `json:"createdAt"`
}

// Pairing is the mutual two-party enrollment record (docs/design/02 section 12).
// It binds a specific invite, owner and proposed peer so approvals cannot be
// replayed onto a different owner/peer (confused-deputy protection).
type Pairing struct {
	ID                    string       `json:"id"`
	InviteID              string       `json:"inviteId"`
	OwnerID               string       `json:"ownerId"`
	ProposedPeerID        string       `json:"proposedPeerId"`
	State                 PairingState `json:"state"`
	OwnerAKeyFingerprint  string       `json:"ownerAKeyFingerprint"`
	PeerBKeyFingerprint   string       `json:"peerBKeyFingerprint"`
	VerificationNonceHash []byte       `json:"-"` // never serialised
	BApprovedAt           *time.Time   `json:"bApprovedAt,omitempty"`
	AApprovedAt           *time.Time   `json:"aApprovedAt,omitempty"`
	ExpiresAt             time.Time    `json:"expiresAt"`
	ActivatedAt           *time.Time   `json:"activatedAt,omitempty"`
	RejectedAt            *time.Time   `json:"rejectedAt,omitempty"`
	RevokedAt             *time.Time   `json:"revokedAt,omitempty"`
	CreatedAt             time.Time    `json:"createdAt"`
}

// PairingApproval is an immutable, signed consent from one operator. It is
// keyed to the pairing (not just the invite) per docs/design/02 section 12.
type PairingApproval struct {
	ID                   string    `json:"id"`
	PairingID            string    `json:"pairingId"`
	InviteID             string    `json:"inviteId"`
	PeerID               string    `json:"peerId"`
	ActorSide            ActorSide `json:"actorSide"`
	PublicKeyFingerprint string    `json:"publicKeyFingerprint"`
	SignedChallenge      []byte    `json:"-"` // never serialised
	ApprovedAt           time.Time `json:"approvedAt"`
}

// Conversation is an owner-initiated, peer-scoped exchange. remote_context_id
// maps to the peer's native A2A contextId and is unique per peer.
type Conversation struct {
	ID              string             `json:"id"`
	OwnerID         string             `json:"ownerId"`
	PeerID          string             `json:"peerId"`
	TopicKey        string             `json:"topicKey,omitempty"`
	RemoteContextID string             `json:"remoteContextId"`
	Status          ConversationStatus `json:"status"`
	ExpiresAt       time.Time          `json:"expiresAt"`
	LastActivityAt  time.Time          `json:"lastActivityAt"`
	CreatedAt       time.Time          `json:"createdAt"`
}

// Turn is a single owner request and its correlated responses.
type Turn struct {
	ID               string     `json:"id"`
	ConversationID   string     `json:"conversationId"`
	InitiatedByOwner bool       `json:"initiatedByOwner"`
	Status           TurnStatus `json:"status"`
	CreatedAt        time.Time  `json:"createdAt"`
}

// Message is a durable record of a protocol message. idempotency_key is unique
// per conversation so retries never double-insert.
type Message struct {
	ID              string          `json:"id"`
	ConversationID  string          `json:"conversationId"`
	TurnID          string          `json:"turnId"`
	ParentMessageID *string         `json:"parentMessageId,omitempty"`
	Kind            string          `json:"kind"`
	BodyJSON        json.RawMessage `json:"-"` // may contain message content; never logged
	IdempotencyKey  string          `json:"idempotencyKey"`
	CreatedAt       time.Time       `json:"createdAt"`
}

// Delivery is an outbox row driving at-least-once delivery with backoff.
//
// ExecState/Quarantined persist the Hub-tracked execution lifecycle durably on
// the row (not only in process memory) so an UNKNOWN quarantine survives a Hub
// restart and the claim queries can exclude quarantined rows in-query.
// AckDeadlineAt is stamped when a send succeeds; if it elapses before an ACK
// arrives the delivery is reclaimed for redelivery.
type Delivery struct {
	ID            string        `json:"id"`
	MessageID     string        `json:"messageId"`
	TargetPeerID  string        `json:"targetPeerId"`
	State         DeliveryState `json:"state"`
	AttemptCount  int           `json:"attemptCount"`
	NextAttemptAt *time.Time    `json:"nextAttemptAt,omitempty"`
	AckDeadlineAt *time.Time    `json:"ackDeadlineAt,omitempty"`
	AckedAt       *time.Time    `json:"ackedAt,omitempty"`
	ExecState     string        `json:"execState,omitempty"`
	Quarantined   bool          `json:"quarantined"`
	LastError     string        `json:"lastError,omitempty"`
	CreatedAt     time.Time     `json:"createdAt"`
}

// Attachment is media/file metadata for a owner<->peer exchange (ADR-009).
// The blob bytes live outside PostgreSQL (see internal/blobstore) and are
// addressed by BlobKey; the row itself is always inserted with
// Status=AttachmentPendingUpload before any blob bytes exist. SHA256 is the
// content digest, not a secret, so (unlike TokenHash/PublicKey) it IS
// serialised: clients are expected to verify it. BlobKey is an internal
// storage pointer API consumers never need (they address attachments by ID).
type Attachment struct {
	ID             string              `json:"id"`
	OwnerID        string              `json:"ownerId"`
	PeerID         string              `json:"peerId"`
	ConversationID string              `json:"conversationId"`
	MessageID      *string             `json:"messageId,omitempty"`
	Direction      AttachmentDirection `json:"direction"`
	MimeType       string              `json:"mimeType"`
	Name           string              `json:"name"`
	SizeBytes      int64               `json:"sizeBytes"`
	SHA256         []byte              `json:"sha256,omitempty"`
	BlobKey        string              `json:"-"` // internal storage pointer, never serialised
	Status         AttachmentStatus    `json:"status"`
	ExpiresAt      time.Time           `json:"expiresAt"`
	CreatedAt      time.Time           `json:"createdAt"`
}

// AuditEvent is an append-only authorization/decision record. metadata_json
// stores fingerprints/metadata, never raw tokens or message bodies.
type AuditEvent struct {
	ID         string          `json:"id"`
	ActorID    string          `json:"actorId"`
	Action     string          `json:"action"`
	TargetID   *string         `json:"targetId,omitempty"`
	Decision   string          `json:"decision"`
	Metadata   json.RawMessage `json:"metadata"`
	HappenedAt time.Time       `json:"happenedAt"`
}
