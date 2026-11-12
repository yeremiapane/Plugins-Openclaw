package v1

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func baseEnvelope() Envelope {
	return Envelope{
		Version:        Version,
		MessageID:      "msg_01K",
		Type:           KindQuestion,
		ConversationID: "conv_01K",
		TurnID:         "turn_01K",
		TargetPeerID:   "peer_01K",
		Timestamp:      time.Date(2026, 10, 13, 10, 0, 0, 0, time.UTC),
		Payload:        json.RawMessage(`{"text":"status?"}`),
	}
}

func TestValidate(t *testing.T) {
	tests := []struct {
		name    string
		mutate  func(*Envelope)
		maxB    int
		wantErr error
	}{
		{"valid question", func(*Envelope) {}, 1024, nil},
		{"valid heartbeat no conversation", func(e *Envelope) {
			e.Type = KindHeartbeat
			e.ConversationID = ""
			e.Payload = nil
		}, 1024, nil},
		{"bad version", func(e *Envelope) { e.Version = 2 }, 1024, ErrBadVersion},
		{"missing message id", func(e *Envelope) { e.MessageID = "" }, 1024, ErrMissingMessageID},
		{"missing type", func(e *Envelope) { e.Type = "" }, 1024, ErrMissingType},
		{"unknown type", func(e *Envelope) { e.Type = "BOGUS" }, 1024, ErrUnknownType},
		{"missing timestamp", func(e *Envelope) { e.Timestamp = time.Time{} }, 1024, ErrMissingTimestamp},
		{"missing conversation", func(e *Envelope) { e.ConversationID = "" }, 1024, ErrMissingConversation},
		{"field too long", func(e *Envelope) { e.ConversationID = strings.Repeat("x", MaxIDLen+1) }, 1024, ErrFieldTooLong},
		{"payload too large", func(e *Envelope) { e.Payload = json.RawMessage(`{"text":"` + strings.Repeat("y", 50) + `"}`) }, 8, ErrNilPayloadTooLarge},
		{"bad payload json", func(e *Envelope) { e.Payload = json.RawMessage(`{not json`) }, 1024, ErrBadPayloadJSON},
		{"no size limit when maxBytes<=0", func(e *Envelope) { e.Payload = json.RawMessage(`{"a":1}`) }, 0, nil},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			env := baseEnvelope()
			tc.mutate(&env)
			err := Validate(env, tc.maxB)
			if tc.wantErr == nil {
				if err != nil {
					t.Fatalf("expected no error, got %v", err)
				}
				return
			}
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("expected %v, got %v", tc.wantErr, err)
			}
		})
	}
}

func TestACL(t *testing.T) {
	tests := []struct {
		kind              MessageKind
		fromOwner         bool
		fromPeer          bool
		fromHub           bool
		rejectedFromPeerT bool
	}{
		{KindQuestion, true, false, false, true},
		{KindClarificationResponse, true, false, false, false},
		{KindConversationClose, true, false, false, false},
		{KindAnswer, false, true, false, false},
		{KindClarificationRequest, false, true, false, false},
		{KindAck, false, true, false, false},
		{KindHeartbeat, false, true, false, false},
		{KindDeliveryStatus, false, false, true, false},
		{KindError, false, false, true, false},
		{KindSessionExpired, false, false, true, false},
		{KindPeerRevoked, false, false, true, false},
		{KindNewConversation, false, false, false, true},
		{KindToolExecute, false, false, false, true},
	}
	for _, tc := range tests {
		t.Run(string(tc.kind), func(t *testing.T) {
			if got := AllowedFromOwner(tc.kind); got != tc.fromOwner {
				t.Errorf("AllowedFromOwner=%v want %v", got, tc.fromOwner)
			}
			if got := AllowedFromPeer(tc.kind); got != tc.fromPeer {
				t.Errorf("AllowedFromPeer=%v want %v", got, tc.fromPeer)
			}
			if got := AllowedFromHub(tc.kind); got != tc.fromHub {
				t.Errorf("AllowedFromHub=%v want %v", got, tc.fromHub)
			}
			if got := ExplicitlyRejectedFromPeer(tc.kind); got != tc.rejectedFromPeerT {
				t.Errorf("ExplicitlyRejectedFromPeer=%v want %v", got, tc.rejectedFromPeerT)
			}
			if !IsKnownKind(tc.kind) {
				t.Errorf("IsKnownKind(%q)=false", tc.kind)
			}
		})
	}
}

func TestPeerCannotSendQuestion(t *testing.T) {
	if AllowedFromPeer(KindQuestion) {
		t.Fatal("peer must not be allowed to send QUESTION")
	}
	if !ExplicitlyRejectedFromPeer(KindQuestion) {
		t.Fatal("peer-sent QUESTION must be explicitly rejected")
	}
}
