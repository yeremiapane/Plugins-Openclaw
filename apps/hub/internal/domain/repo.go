package domain

import (
	"context"
	"time"
)

// This file defines the storage contracts the whole control plane depends on.
// Later waves (enrollment, conversation, delivery, api/wss) are written against
// these interfaces, so they are kept small, focused and ctx-first. Two concrete
// implementations exist: internal/storage/inmem (tests) and
// internal/storage/postgres (production).
//
// Error convention: methods return the domain sentinel errors (ErrNotFound,
// ErrConflict, ErrExpired, ...) wrapped with %w.

// OwnerRepo persists owner records and their Ed25519 public keys.
type OwnerRepo interface {
	CreateOwner(ctx context.Context, o Owner) (Owner, error)
	GetOwner(ctx context.Context, id string) (Owner, error)
	// AddOwnerKey stores an owner public key. If k.Active is true it becomes the
	// owner's sole active key: any previously active key for the same owner is
	// retired atomically so the "one active key per owner" invariant holds.
	// A duplicate (owner_id, key_fingerprint) returns ErrConflict.
	AddOwnerKey(ctx context.Context, k OwnerKey) (OwnerKey, error)
	// ActivateOwnerKey makes a fingerprint that is already stored the owner's
	// sole active key. Any other active key is retired in the same transaction.
	// ErrNotFound means that fingerprint was never stored for the owner.
	ActivateOwnerKey(ctx context.Context, ownerID, fingerprint string, at time.Time) (OwnerKey, error)
	// GetActiveOwnerKey returns the owner's currently active key, or ErrNotFound
	// if the owner has no active key registered.
	GetActiveOwnerKey(ctx context.Context, ownerID string) (OwnerKey, error)
	// ResolveOwnerKey returns a stored owner key by (ownerID, fingerprint)
	// regardless of its active flag, so a signature made with a recently rotated
	// key can still be resolved. Returns ErrNotFound if no such key exists.
	ResolveOwnerKey(ctx context.Context, ownerID, fingerprint string) (OwnerKey, error)
}

// InviteRepo mints and redeems single-use invites.
type InviteRepo interface {
	// MintInvite stores a new pending invite (token hash only).
	MintInvite(ctx context.Context, inv Invite) (Invite, error)
	// GetInvite fetches an invite by id.
	GetInvite(ctx context.Context, id string) (Invite, error)
	// RedeemInviteAtomic atomically marks the invite identified by tokenHash as
	// redeemed and returns it. It is the single-use choke point: a concurrent
	// second redeem MUST fail. Returns ErrNotFound (no match), ErrExpired
	// (past TTL), ErrRevoked, or ErrConflict (already redeemed).
	RedeemInviteAtomic(ctx context.Context, tokenHash []byte, now time.Time) (Invite, error)
	// RevokeInvite marks a pending invite revoked.
	RevokeInvite(ctx context.Context, id string, now time.Time) error
	// ListInvitesByOwner is a read-only, newest-first page of an owner's
	// invites. Token and nonce hashes are loaded but never serialised.
	ListInvitesByOwner(ctx context.Context, ownerID string, page Page) ([]Invite, error)
}

// PeerRepo persists enrolled peers and their status transitions.
type PeerRepo interface {
	CreatePeer(ctx context.Context, p Peer) (Peer, error)
	GetPeer(ctx context.Context, id string) (Peer, error)
	// ListPeersByOwner returns peers for an owner, optionally filtered by status.
	ListPeersByOwner(ctx context.Context, ownerID string, statuses ...PeerStatus) ([]Peer, error)
	// UpdatePeerStatus transitions a peer to a new status.
	UpdatePeerStatus(ctx context.Context, id string, status PeerStatus) error
	// SetLastSeen records the latest authenticated activity for presence.
	SetLastSeen(ctx context.Context, id string, at time.Time) error
	// RevokePeer sets status=revoked, stamps revoked_at, replaces the public
	// key so the old credential cannot authenticate, closes live conversations,
	// expires in-flight turns, and dead-letters undelivered outbox rows.
	RevokePeer(ctx context.Context, id string, at time.Time) error
	// PurgeRevokedPeer deletes a revoked peer and the rows that belong to it.
	// A peer that is not revoked is left unchanged and returns ErrInvalidState.
	PurgeRevokedPeer(ctx context.Context, id string) error
	// UpdatePeerDescription sets the owner-authored description (nil clears
	// it). The peer itself never calls this; it is only reachable via
	// owner-authenticated, live-guard-proven paths (see enrollment.Service).
	UpdatePeerDescription(ctx context.Context, id string, description *string) error
	// UpdatePeerDisplayName sets the owner-authored display name (nil clears).
	UpdatePeerDisplayName(ctx context.Context, id string, name *string) error
	// UpdatePeerTags replaces the owner-authored tags (nil/empty clears).
	UpdatePeerTags(ctx context.Context, id string, tags []string) error
	// SetPeerAutostart turns the peer's autostart service on or off.
	SetPeerAutostart(ctx context.Context, id string, on bool) error
	// SetPeerServiceState records what the peer reported about its own OS service.
	SetPeerServiceState(ctx context.Context, id string, state string) error
}

// PairingRepo drives the mutual two-party pairing state machine.
type PairingRepo interface {
	CreatePairing(ctx context.Context, p Pairing) (Pairing, error)
	GetPairing(ctx context.Context, id string) (Pairing, error)
	// ListPairingsByOwner returns an owner's pairings. When nonTerminalOnly is
	// true, pairings whose state is Terminal (active/rejected/expired/revoked)
	// are excluded so a caller can list only those still awaiting an approval
	// decision.
	ListPairingsByOwner(ctx context.Context, ownerID string, nonTerminalOnly bool) ([]Pairing, error)
	// RecordApproval persists an immutable signed approval and stamps the
	// corresponding side timestamp on the pairing. A second approval for the
	// same (pairing, actor_side) MUST fail with ErrConflict.
	RecordApproval(ctx context.Context, a PairingApproval) error
	// ActivateIfBothApproved atomically verifies that both OWNER_A and OWNER_B
	// approvals are recorded, the pairing is not expired/rejected/revoked, then
	// promotes the pairing to active and the peer to PeerActive, returning the
	// activated peer. If both approvals are not present it returns ErrNotApproved
	// and leaves state unchanged.
	ActivateIfBothApproved(ctx context.Context, pairingID string, now time.Time) (Peer, error)
	// RejectPairing moves the pairing to rejected.
	RejectPairing(ctx context.Context, id string, at time.Time) error
	// RevokePairing moves the pairing to revoked.
	RevokePairing(ctx context.Context, id string, at time.Time) error
}

// ConversationRepo persists owner-initiated conversations.
type ConversationRepo interface {
	CreateConversation(ctx context.Context, c Conversation) (Conversation, error)
	GetConversation(ctx context.Context, id string) (Conversation, error)
	// GetByContext looks up a conversation by (peerID, remoteContextID), the
	// UNIQUE pairing used for follow-ups.
	GetByContext(ctx context.Context, peerID, remoteContextID string) (Conversation, error)
	UpdateStatus(ctx context.Context, id string, status ConversationStatus) error
	// TouchActivity atomically bumps last_activity_at and its corresponding
	// absolute expiry deadline. Keeping these fields together prevents an old
	// expires_at value from permanently pinning a recently-active row at the
	// front of the expiry sweep.
	TouchActivity(ctx context.Context, id string, at, expiresAt time.Time) error
	// UpdateStatusAndActivity atomically changes the FSM state and resets the
	// activity/deadline pair for that state (for example ACTIVE ->
	// WAITING_CLARIFICATION with the shorter clarification timeout).
	UpdateStatusAndActivity(ctx context.Context, id string, expectedStatus, status ConversationStatus, at, expiresAt time.Time) (bool, error)
	// ExpireIfIdle is the expiry sweep's compare-and-set. It transitions only
	// when the conversation is still in expectedStatus and has had no activity
	// after cutoff, closing the read/activity/update race.
	ExpireIfIdle(ctx context.Context, id string, expectedStatus ConversationStatus, cutoff time.Time) (bool, error)
	// DeferExpiry moves expires_at forward for a conversation the sweep found
	// still live under a longer policy window. It never moves it backward and
	// only applies while the conversation is still in expectedStatus.
	DeferExpiry(ctx context.Context, id string, expectedStatus ConversationStatus, expiresAt time.Time) error
	// ListExpired returns active/waiting conversations whose expires_at <= now.
	ListExpired(ctx context.Context, now time.Time, limit int) ([]Conversation, error)
	// ListConversationsByOwner is a read-only, newest-first page of an owner's
	// conversations, optionally narrowed by peer and status.
	ListConversationsByOwner(ctx context.Context, ownerID string, f ConversationFilter) ([]Conversation, error)
	// CountConversationsByPeer tallies an owner's conversations with one peer.
	CountConversationsByPeer(ctx context.Context, ownerID, peerID string) (ConversationCounts, error)
}

// TurnRepo persists owner turns.
type TurnRepo interface {
	CreateTurn(ctx context.Context, t Turn) (Turn, error)
	GetTurn(ctx context.Context, id string) (Turn, error)
	UpdateTurnStatus(ctx context.Context, id string, status TurnStatus) error
	// UpdateActiveTurnStatusByConversation transitions conversationID's turn to
	// status only if it is still ACTIVE, looked up by conversation rather than
	// by turn ID. Unlike UpdateTurnStatus, a no-op match (nothing currently
	// active) is success, not ErrNotFound — callers use this to force a
	// conversation's turn to a terminal DB status even when they no longer
	// hold its exact turn ID (e.g. an in-memory reservation lost to a
	// process restart), so the turn never stays ACTIVE forever with no
	// possible answer.
	UpdateActiveTurnStatusByConversation(ctx context.Context, conversationID string, status TurnStatus) error
	// ListStaleActive returns up to limit turns that are still ACTIVE but were
	// created at or before cutoff. Backs the turn-timeout sweep: a turn whose
	// peer never answers must not occupy its peer's concurrent-turn quota slot
	// indefinitely (see Service.ExpireIdle).
	ListStaleActive(ctx context.Context, cutoff time.Time, limit int) ([]Turn, error)
}

// MessageRepo persists messages with per-conversation idempotency.
type MessageRepo interface {
	// InsertMessageIdempotent inserts m. If a message with the same
	// (conversation_id, idempotency_key) already exists, it returns the existing
	// message with inserted=false and no error. Otherwise inserted=true.
	InsertMessageIdempotent(ctx context.Context, m Message) (stored Message, inserted bool, err error)
	GetMessage(ctx context.Context, id string) (Message, error)
	// ListByConversation returns every message of a conversation, ordered by
	// created_at ascending (oldest first). Backs the owner-facing "check for an
	// answer" read path.
	ListByConversation(ctx context.Context, conversationID string) ([]Message, error)
}

// DeliveryRepo is the durable outbox driver.
type DeliveryRepo interface {
	Enqueue(ctx context.Context, d Delivery) (Delivery, error)
	// ClaimDue atomically claims up to limit pending, non-quarantined deliveries
	// whose next_attempt_at <= now, marking them in_flight so concurrent workers
	// do not double-dispatch. Quarantined rows are excluded in-query so an
	// UNKNOWN-reconciled delivery is never auto-dispatched, even after restart.
	ClaimDue(ctx context.Context, now time.Time, limit int) ([]Delivery, error)
	// StampAckDeadline durably records ack_deadline_at IMMEDIATELY BEFORE a
	// send is attempted (it is not a confirmation that the send succeeded).
	// This closes the window where SendToPeer succeeds but the subsequent
	// MarkSent bookkeeping call fails (e.g. a transient DB error): the
	// deadline is already in place, so the row can never be left in_flight
	// with ack_deadline_at IS NULL forever — a state ReclaimStuckInFlight's
	// query can never select. It does not touch exec_state; MarkSent still
	// performs the authoritative post-send RUNNING transition.
	StampAckDeadline(ctx context.Context, id string, ackDeadline time.Time) error
	// MarkSent records that a dispatch succeeded: the row stays in_flight, its
	// execution state becomes RUNNING and ack_deadline_at is (re)stamped so a
	// lost ACK can be detected and the delivery reclaimed for redelivery.
	MarkSent(ctx context.Context, id string, ackDeadline time.Time) error
	// ReclaimStuckInFlight atomically returns up to limit in_flight,
	// non-quarantined deliveries whose ack_deadline_at <= now back to pending
	// (attempt_count incremented, due now) and returns the reclaimed rows so the
	// caller can dead-letter any that have exhausted their attempts. The
	// deterministic delivery id + peer-side idempotency make redelivery safe.
	ReclaimStuckInFlight(ctx context.Context, now time.Time, limit int) ([]Delivery, error)
	// Quarantine durably marks a delivery blocked from auto-dispatch (execution
	// outcome UNKNOWN), recording a non-sensitive reason. Idempotent.
	Quarantine(ctx context.Context, id string, reason string) error
	// Ack marks a delivery acked (terminal success, execution COMPLETED).
	Ack(ctx context.Context, id string, at time.Time) error
	// Retry reschedules a delivery with an incremented attempt count and a new
	// next_attempt_at, recording a (non-sensitive) error reason.
	Retry(ctx context.Context, id string, nextAttemptAt time.Time, reason string) error
	// DeadLetter marks a delivery permanently failed.
	DeadLetter(ctx context.Context, id string, reason string) error
	GetDelivery(ctx context.Context, id string) (Delivery, error)
	// ListDeliveriesByOwner is a read-only, newest-first page of outbox rows
	// whose target peer belongs to ownerID.
	ListDeliveriesByOwner(ctx context.Context, ownerID string, f DeliveryFilter) ([]Delivery, error)
}

// AuditRepo appends immutable audit events.
type AuditRepo interface {
	Append(ctx context.Context, e AuditEvent) error
	// List is a read-only, newest-first page of audit events. The audit trail is
	// append-only; there is deliberately no update or delete counterpart.
	List(ctx context.Context, f AuditFilter) ([]AuditEvent, error)
}

// GuardNonceRepo atomically consumes live-owner guard nonces. Implementations
// must provide cluster-wide single-use semantics: exactly one concurrent caller
// may consume a nonce key before its expiry. Storage errors fail the guard
// closed at the authentication layer.
type GuardNonceRepo interface {
	ConsumeGuardNonce(ctx context.Context, key string, now, expiresAt time.Time) (consumed bool, err error)
}

// AttachmentRepo persists media/file attachment metadata (ADR-009). Blob
// bytes themselves are never touched here; see internal/blobstore.
type AttachmentRepo interface {
	// CreateAttachment stores a new attachment row. Callers MUST create the
	// row with Status=AttachmentPendingUpload before writing any blob bytes,
	// so a crash mid-upload leaves only an orphaned row (reclaimed by
	// ListExpired), never an orphaned blob.
	CreateAttachment(ctx context.Context, a Attachment) (Attachment, error)
	// GetAttachment fetches an attachment by id. Returns ErrNotFound if absent.
	GetAttachment(ctx context.Context, id string) (Attachment, error)
	// MarkStored atomically records the verified digest/size, extends
	// expires_at to the caller-supplied deadline (the short pending-upload
	// window is over; a stored attachment gets the full attachment TTL) and
	// transitions the row to AttachmentStored. Returns ErrNotFound if no such
	// attachment exists.
	MarkStored(ctx context.Context, id string, sha256 []byte, sizeBytes int64, expiresAt time.Time) (Attachment, error)
	// ListExpiredAttachments returns attachments whose expires_at <= now,
	// regardless of status (both still-pending and already-stored rows are
	// swept), up to limit rows. Named distinctly from ConversationRepo's
	// ListExpired because both interfaces are implemented by the same
	// concrete Store type in each storage backend, and Go does not allow two
	// methods of the same name with different signatures on one receiver.
	ListExpiredAttachments(ctx context.Context, now time.Time, limit int) ([]Attachment, error)
	// DeleteAttachment permanently removes the metadata row. Callers delete
	// the underlying blob (if any) separately via internal/blobstore.
	DeleteAttachment(ctx context.Context, id string) error
	// ListPeerBlobKeys returns blob keys for attachments of this peer, including
	// files stored on its conversations. Callers delete the blobs themselves.
	ListPeerBlobKeys(ctx context.Context, peerID string) ([]string, error)
}

// Store aggregates every repository and provides transactional execution.
// Implementations must be safe for concurrent use.
type Store interface {
	Owners() OwnerRepo
	Invites() InviteRepo
	Peers() PeerRepo
	Pairings() PairingRepo
	Conversations() ConversationRepo
	Turns() TurnRepo
	Messages() MessageRepo
	Deliveries() DeliveryRepo
	Audit() AuditRepo
	GuardNonces() GuardNonceRepo
	Attachments() AttachmentRepo

	// WithTx runs fn inside a transaction. The Store passed to fn is scoped to
	// that transaction; returning a non-nil error rolls back. Nested WithTx
	// behaviour is implementation-defined.
	WithTx(ctx context.Context, fn func(ctx context.Context, tx Store) error) error

	// Ping verifies backend connectivity (used by /readyz).
	Ping(ctx context.Context) error

	// Close releases underlying resources.
	Close() error
}
