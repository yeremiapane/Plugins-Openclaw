package domain

import "errors"

// Sentinel errors shared across the control plane. Storage and business layers
// wrap these with %w so callers can match with errors.Is and map to transport
// status codes without leaking internal detail.
var (
	// ErrNotFound indicates a requested entity does not exist.
	ErrNotFound = errors.New("not found")
	// ErrConflict indicates a uniqueness/state conflict (e.g. a second redeem
	// of a single-use invite, or a duplicate idempotency key).
	ErrConflict = errors.New("conflict")
	// ErrRevoked indicates the peer/credential has been revoked.
	ErrRevoked = errors.New("revoked")
	// ErrExpired indicates a TTL has elapsed (invite, conversation, challenge).
	ErrExpired = errors.New("expired")
	// ErrUnauthorized indicates the caller lacks a valid owner/peer grant.
	ErrUnauthorized = errors.New("unauthorized")
	// ErrInvalidState indicates the operation is not permitted in the current
	// state machine position (fail-closed).
	ErrInvalidState = errors.New("invalid state")
	// ErrNotApproved indicates mutual pairing approval is incomplete.
	ErrNotApproved = errors.New("not fully approved")
	// ErrValidation indicates a structural/semantic validation failure.
	ErrValidation = errors.New("validation failed")
)
