//go:build contractgen

package v1

// Regenerate kinds-acl.json with:
//
//	go test -tags contractgen -run TestGenerateContractVectors ./v1

import (
	"encoding/json"
	"path/filepath"
	"testing"
)

var allContractKinds = []MessageKind{
	KindQuestion, KindClarificationResponse, KindConversationClose,
	KindAnswer, KindClarificationRequest, KindAck, KindHeartbeat,
	KindDeliveryStatus, KindError, KindSessionExpired, KindPeerRevoked,
	KindNewConversation, KindToolExecute,
}

func mustRawJSON(t *testing.T, v string) json.RawMessage {
	t.Helper()
	if !json.Valid([]byte(v)) {
		t.Fatalf("not valid JSON: %s", v)
	}
	return json.RawMessage(v)
}

func TestGenerateContractVectors(t *testing.T) {
	var out kindsACLVectors
	out.ConversationBound = map[string]bool{}

	for _, k := range allContractKinds {
		ks := string(k)
		out.KnownKinds = append(out.KnownKinds, ks)
		out.ConversationBound[ks] = IsConversationBound(k)
		if AllowedFromOwner(k) {
			out.OwnerAllowed = append(out.OwnerAllowed, ks)
		}
		if AllowedFromPeer(k) {
			out.PeerAllowed = append(out.PeerAllowed, ks)
		}
		if AllowedFromHub(k) {
			out.HubAllowed = append(out.HubAllowed, ks)
		}
		if ExplicitlyRejectedFromPeer(k) {
			out.RejectedFromPeer = append(out.RejectedFromPeer, ks)
		}
	}
	out.UnknownKinds = []string{"WHATEVER", "NOPE"}

	out.StructuralCases = []structuralCase{
		{
			Name:     "valid conversation-bound frame",
			Envelope: mustRawJSON(t, `{"version":1,"messageId":"m-1","type":"QUESTION","conversationId":"c-1","timestamp":"2026-01-02T03:04:05Z"}`),
			Valid:    true,
		},
		{
			Name:     "missing messageId",
			Envelope: mustRawJSON(t, `{"version":1,"type":"QUESTION","conversationId":"c-1","timestamp":"2026-01-02T03:04:05Z"}`),
			Valid:    false,
		},
		{
			Name:     "unknown kind",
			Envelope: mustRawJSON(t, `{"version":1,"messageId":"m-2","type":"WHATEVER","conversationId":"c-1","timestamp":"2026-01-02T03:04:05Z"}`),
			Valid:    false,
		},
		{
			Name:     "ACK without conversationId is valid (transport frame)",
			Envelope: mustRawJSON(t, `{"version":1,"messageId":"m-3","type":"ACK","timestamp":"2026-01-02T03:04:05Z"}`),
			Valid:    true,
		},
		{
			Name:     "QUESTION without conversationId is invalid (conversation-bound)",
			Envelope: mustRawJSON(t, `{"version":1,"messageId":"m-4","type":"QUESTION","timestamp":"2026-01-02T03:04:05Z"}`),
			Valid:    false,
		},
	}

	writeContractVectorFile(t, filepath.Join(contractVectorsDir(t), "kinds-acl.json"), out)
}
