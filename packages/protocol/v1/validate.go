package v1

import (
	"encoding/json"
	"errors"
	"fmt"
	"unicode/utf8"
)

const (
	// MaxIDLen caps the length of any id-shaped envelope field.
	MaxIDLen = 128
	// MaxTypeLen caps the message type string length.
	MaxTypeLen = 64
)

var (
	ErrNilPayloadTooLarge  = errors.New("protocol: payload exceeds max bytes")
	ErrBadVersion          = errors.New("protocol: unsupported envelope version")
	ErrMissingMessageID    = errors.New("protocol: messageId is required")
	ErrMissingType         = errors.New("protocol: type is required")
	ErrUnknownType         = errors.New("protocol: unknown message type")
	ErrMissingTimestamp    = errors.New("protocol: timestamp is required")
	ErrMissingConversation = errors.New("protocol: conversationId is required for this kind")
	ErrFieldTooLong        = errors.New("protocol: field exceeds max length")
	ErrInvalidUTF8         = errors.New("protocol: field is not valid UTF-8")
	ErrBadPayloadJSON      = errors.New("protocol: payload is not valid JSON")
)

// Validate checks envelope structure independently of authentication and ACLs.
// A non-positive maxBytes disables the payload-size check.
func Validate(env Envelope, maxBytes int) error {
	if env.Version != Version {
		return fmt.Errorf("%w: got %d want %d", ErrBadVersion, env.Version, Version)
	}

	if env.MessageID == "" {
		return ErrMissingMessageID
	}
	if env.Type == "" {
		return ErrMissingType
	}
	if !IsKnownKind(env.Type) {
		return fmt.Errorf("%w: %q", ErrUnknownType, env.Type)
	}
	if env.Timestamp.IsZero() {
		return ErrMissingTimestamp
	}

	limited := []struct {
		name  string
		value string
		max   int
	}{
		{"messageId", env.MessageID, MaxIDLen},
		{"type", string(env.Type), MaxTypeLen},
		{"conversationId", env.ConversationID, MaxIDLen},
		{"turnId", env.TurnID, MaxIDLen},
		{"replyTo", env.ReplyTo, MaxIDLen},
		{"fromPeerId", env.FromPeerID, MaxIDLen},
		{"targetPeerId", env.TargetPeerID, MaxIDLen},
	}
	for _, f := range limited {
		if !utf8.ValidString(f.value) {
			return fmt.Errorf("%w: %s", ErrInvalidUTF8, f.name)
		}
		if len(f.value) > f.max {
			return fmt.Errorf("%w: %s (%d > %d)", ErrFieldTooLong, f.name, len(f.value), f.max)
		}
	}

	if IsConversationBound(env.Type) && env.ConversationID == "" {
		return fmt.Errorf("%w: %s", ErrMissingConversation, env.Type)
	}

	if n := len(env.Payload); n > 0 {
		if maxBytes > 0 && n > maxBytes {
			return fmt.Errorf("%w: %d > %d", ErrNilPayloadTooLarge, n, maxBytes)
		}
		if !json.Valid(env.Payload) {
			return ErrBadPayloadJSON
		}
	}

	return nil
}
