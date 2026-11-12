package v1

// MessageKind identifies a SuperLink v1 message and its allowed direction.
type MessageKind string

const (
	// Owner to peer.
	KindQuestion              MessageKind = "QUESTION"
	KindClarificationResponse MessageKind = "CLARIFICATION_RESPONSE"
	KindConversationClose     MessageKind = "CONVERSATION_CLOSE"

	// Peer to owner, plus transport frames.
	KindAnswer               MessageKind = "ANSWER"
	KindClarificationRequest MessageKind = "CLARIFICATION_REQUEST"
	KindAck                  MessageKind = "ACK"
	KindHeartbeat            MessageKind = "HEARTBEAT"

	// Hub-originated.
	KindDeliveryStatus MessageKind = "DELIVERY_STATUS"
	KindError          MessageKind = "ERROR"
	KindSessionExpired MessageKind = "SESSION_EXPIRED"
	KindPeerRevoked    MessageKind = "PEER_REVOKED"

	// Known peer policy violations, retained for explicit denial and audit.
	KindNewConversation MessageKind = "NEW_CONVERSATION"
	KindToolExecute     MessageKind = "TOOL_EXECUTE"
)

var ownerKinds = map[MessageKind]struct{}{
	KindQuestion:              {},
	KindClarificationResponse: {},
	KindConversationClose:     {},
}

var peerKinds = map[MessageKind]struct{}{
	KindAnswer:               {},
	KindClarificationRequest: {},
	KindAck:                  {},
	KindHeartbeat:            {},
}

var hubKinds = map[MessageKind]struct{}{
	KindDeliveryStatus: {},
	KindError:          {},
	KindSessionExpired: {},
	KindPeerRevoked:    {},
}

var rejectedFromPeer = map[MessageKind]struct{}{
	KindQuestion:        {},
	KindNewConversation: {},
	KindToolExecute:     {},
}

var allKinds = func() map[MessageKind]struct{} {
	m := make(map[MessageKind]struct{})
	for k := range ownerKinds {
		m[k] = struct{}{}
	}
	for k := range peerKinds {
		m[k] = struct{}{}
	}
	for k := range hubKinds {
		m[k] = struct{}{}
	}
	m[KindNewConversation] = struct{}{}
	m[KindToolExecute] = struct{}{}
	return m
}()

// IsKnownKind reports whether k is a recognised v1 message kind.
func IsKnownKind(k MessageKind) bool {
	_, ok := allKinds[k]
	return ok
}

// AllowedFromOwner reports whether an owner may send kind k to a peer.
func AllowedFromOwner(k MessageKind) bool {
	_, ok := ownerKinds[k]
	return ok
}

// AllowedFromPeer reports whether a peer may send kind k toward the owner.
func AllowedFromPeer(k MessageKind) bool {
	_, ok := peerKinds[k]
	return ok
}

// AllowedFromHub reports whether the Hub may originate kind k.
func AllowedFromHub(k MessageKind) bool {
	_, ok := hubKinds[k]
	return ok
}

// ExplicitlyRejectedFromPeer reports whether k requires denial and audit.
func ExplicitlyRejectedFromPeer(k MessageKind) bool {
	_, ok := rejectedFromPeer[k]
	return ok
}

// IsConversationBound reports whether k requires a ConversationID.
func IsConversationBound(k MessageKind) bool {
	switch k {
	case KindAck, KindHeartbeat:
		return false
	default:
		return IsKnownKind(k)
	}
}
