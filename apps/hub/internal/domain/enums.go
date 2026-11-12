package domain

// This file defines the control-plane state enumerations. The string values
// are the canonical lowercase forms persisted in PostgreSQL and enforced by
// CHECK constraints in migrations/0001_init.sql. Keep the two in sync.

// PeerStatus is the pairing/connection status stored on peers.status.
type PeerStatus string

const (
	PeerPendingB         PeerStatus = "pending_b"         // redeemed, awaiting B local approval
	PeerPendingA         PeerStatus = "pending_a"         // B approved, awaiting owner A approval
	PeerMutuallyVerified PeerStatus = "mutually_verified" // both approved, pre-activation commit
	PeerActive           PeerStatus = "active"            // active + currently connected
	PeerOffline          PeerStatus = "offline"           // paired but WSS disconnected
	PeerRevoked          PeerStatus = "revoked"           // revoked by either side
	PeerRejected         PeerStatus = "rejected"          // pairing rejected before activation
)

// Valid reports whether s is a known peer status.
func (s PeerStatus) Valid() bool { return contains(peerStatuses, s) }

var peerStatuses = []PeerStatus{
	PeerPendingB, PeerPendingA, PeerMutuallyVerified,
	PeerActive, PeerOffline, PeerRevoked, PeerRejected,
}

// PeerStatuses returns all valid peer statuses (used for CHECK constraint docs).
func PeerStatuses() []PeerStatus { return append([]PeerStatus(nil), peerStatuses...) }

// PairingState is the enrollment state machine position stored on pairings.state.
type PairingState string

const (
	PairingInvited          PairingState = "invited"
	PairingJoinRequested    PairingState = "join_requested"
	PairingPendingBApproval PairingState = "pending_b_approval"
	PairingPendingAApproval PairingState = "pending_a_approval"
	PairingMutuallyVerified PairingState = "mutually_verified"
	PairingActive           PairingState = "active"
	PairingRejected         PairingState = "rejected"
	PairingExpired          PairingState = "expired"
	PairingRevoked          PairingState = "revoked"
)

// Valid reports whether s is a known pairing state.
func (s PairingState) Valid() bool { return contains(pairingStates, s) }

// Terminal reports whether the pairing flow has ended and the state can no
// longer change: active (succeeded) or rejected/expired/revoked (aborted).
// Non-terminal pairings are still awaiting an approval decision. Callers listing
// "pending" pairings exclude the terminal ones.
func (s PairingState) Terminal() bool {
	switch s {
	case PairingActive, PairingRejected, PairingExpired, PairingRevoked:
		return true
	default:
		return false
	}
}

var pairingStates = []PairingState{
	PairingInvited, PairingJoinRequested, PairingPendingBApproval,
	PairingPendingAApproval, PairingMutuallyVerified, PairingActive,
	PairingRejected, PairingExpired, PairingRevoked,
}

// PairingStates returns all valid pairing states.
func PairingStates() []PairingState { return append([]PairingState(nil), pairingStates...) }

// InviteState is a derived lifecycle for an invite (not a stored column; the
// invites table tracks redeemed_at/expires_at and derives state from them).
type InviteState string

const (
	InvitePending  InviteState = "pending"
	InviteRedeemed InviteState = "redeemed"
	InviteExpired  InviteState = "expired"
	InviteRevoked  InviteState = "revoked"
)

// ActorSide identifies which operator signed a pairing approval.
type ActorSide string

const (
	ActorOwnerA ActorSide = "OWNER_A"
	ActorOwnerB ActorSide = "OWNER_B"
)

// Valid reports whether s is a known actor side.
func (s ActorSide) Valid() bool { return s == ActorOwnerA || s == ActorOwnerB }

// ActorSides returns all valid actor sides.
func ActorSides() []ActorSide { return []ActorSide{ActorOwnerA, ActorOwnerB} }

// ConversationStatus is the conversation state machine position.
type ConversationStatus string

const (
	ConversationActive               ConversationStatus = "active"
	ConversationWaitingClarification ConversationStatus = "waiting_clarification"
	ConversationClosed               ConversationStatus = "closed"
	ConversationExpired              ConversationStatus = "expired"
)

// Valid reports whether s is a known conversation status.
func (s ConversationStatus) Valid() bool { return contains(conversationStatuses, s) }

var conversationStatuses = []ConversationStatus{
	ConversationActive, ConversationWaitingClarification,
	ConversationClosed, ConversationExpired,
}

// ConversationStatuses returns all valid conversation statuses.
func ConversationStatuses() []ConversationStatus {
	return append([]ConversationStatus(nil), conversationStatuses...)
}

// TurnStatus is the lifecycle of a single owner-initiated turn.
type TurnStatus string

const (
	TurnPending              TurnStatus = "pending"
	TurnActive               TurnStatus = "active"
	TurnWaitingClarification TurnStatus = "waiting_clarification"
	TurnCompleted            TurnStatus = "completed"
	TurnExpired              TurnStatus = "expired"
	TurnFailed               TurnStatus = "failed"
)

// Valid reports whether s is a known turn status.
func (s TurnStatus) Valid() bool { return contains(turnStatuses, s) }

var turnStatuses = []TurnStatus{
	TurnPending, TurnActive, TurnWaitingClarification,
	TurnCompleted, TurnExpired, TurnFailed,
}

// TurnStatuses returns all valid turn statuses.
func TurnStatuses() []TurnStatus { return append([]TurnStatus(nil), turnStatuses...) }

// DeliveryState is the outbox delivery lifecycle.
type DeliveryState string

const (
	DeliveryPending    DeliveryState = "pending"
	DeliveryInFlight   DeliveryState = "in_flight"
	DeliveryAcked      DeliveryState = "acked"
	DeliveryFailed     DeliveryState = "failed"
	DeliveryDeadLetter DeliveryState = "dead_letter"
)

// Valid reports whether s is a known delivery state.
func (s DeliveryState) Valid() bool { return contains(deliveryStates, s) }

var deliveryStates = []DeliveryState{
	DeliveryPending, DeliveryInFlight, DeliveryAcked,
	DeliveryFailed, DeliveryDeadLetter,
}

// DeliveryStates returns all valid delivery states.
func DeliveryStates() []DeliveryState { return append([]DeliveryState(nil), deliveryStates...) }

// OwnerStatus is the lifecycle of an owner record.
type OwnerStatus string

const (
	OwnerActive   OwnerStatus = "active"
	OwnerDisabled OwnerStatus = "disabled"
)

// Valid reports whether s is a known owner status.
func (s OwnerStatus) Valid() bool { return s == OwnerActive || s == OwnerDisabled }

// OwnerStatuses returns all valid owner statuses.
func OwnerStatuses() []OwnerStatus { return []OwnerStatus{OwnerActive, OwnerDisabled} }

// AttachmentDirection records which side originated an attachment, matching
// the asymmetric upload paths in ADR-009 (owner->peer uploads go through
// POST /v1/attachments or inline WSS; peer->owner uploads go through the
// superlink_attach tool).
type AttachmentDirection string

const (
	AttachmentOwnerToPeer AttachmentDirection = "owner_to_peer"
	AttachmentPeerToOwner AttachmentDirection = "peer_to_owner"
)

// Valid reports whether d is a known attachment direction.
func (d AttachmentDirection) Valid() bool { return contains(attachmentDirections, d) }

var attachmentDirections = []AttachmentDirection{AttachmentOwnerToPeer, AttachmentPeerToOwner}

// AttachmentDirections returns all valid attachment directions.
func AttachmentDirections() []AttachmentDirection {
	return append([]AttachmentDirection(nil), attachmentDirections...)
}

// AttachmentStatus is the lifecycle of a stored attachment blob.
type AttachmentStatus string

const (
	// AttachmentPendingUpload is stamped the moment the metadata row is
	// created, strictly BEFORE any blob bytes are written. This ordering is
	// what makes a crash mid-upload leave only an orphaned row (reclaimed by
	// the TTL sweep), never an orphaned, unreferenced blob.
	AttachmentPendingUpload AttachmentStatus = "pending_upload"
	AttachmentStored        AttachmentStatus = "stored"
	AttachmentExpired       AttachmentStatus = "expired"
)

// Valid reports whether s is a known attachment status.
func (s AttachmentStatus) Valid() bool { return contains(attachmentStatuses, s) }

var attachmentStatuses = []AttachmentStatus{AttachmentPendingUpload, AttachmentStored, AttachmentExpired}

// AttachmentStatuses returns all valid attachment statuses.
func AttachmentStatuses() []AttachmentStatus {
	return append([]AttachmentStatus(nil), attachmentStatuses...)
}

func contains[T comparable](xs []T, x T) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}
