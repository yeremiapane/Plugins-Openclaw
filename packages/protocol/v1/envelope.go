// Package v1 defines the SuperLink v1 WSS wire protocol.
// Envelope identity fields are advisory; ACLs use transport authentication.
package v1

import (
	"encoding/json"
	"time"
)

// Version is the protocol version implemented by this package.
const Version = 1

// Envelope is the SuperLink v1 WSS message frame.
type Envelope struct {
	Version int `json:"version"`
	// MessageID is also the delivery idempotency key.
	MessageID      string      `json:"messageId"`
	Type           MessageKind `json:"type"`
	ConversationID string      `json:"conversationId,omitempty"`
	TurnID         string      `json:"turnId,omitempty"`
	// ReplyTo references the message being answered.
	ReplyTo string `json:"replyTo,omitempty"`
	// FromPeerID must not be trusted for authentication or ACLs.
	FromPeerID   string    `json:"fromPeerId,omitempty"`
	TargetPeerID string    `json:"targetPeerId,omitempty"`
	Timestamp    time.Time `json:"timestamp"`
	// Payload stays raw so validation can enforce limits before decoding it.
	Payload json.RawMessage `json:"payload,omitempty"`
}

// PayloadBytes returns the number of bytes in the raw payload.
func (e Envelope) PayloadBytes() int {
	return len(e.Payload)
}
