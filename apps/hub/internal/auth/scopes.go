// Package auth separates bearer identity/scopes from fresh, action-bound owner intent.
package auth

// Scope is one owner capability declared by a route.
type Scope string

const (
	ScopePeerInvite            Scope = "peer.invite"
	ScopePeerList              Scope = "peer.list"
	ScopePeerRevoke            Scope = "peer.revoke"
	ScopeConversationInit      Scope = "conversation.initiate"
	ScopeConversationAsk       Scope = "conversation.ask"
	ScopeClarificationAnswer   Scope = "clarification.answer"
	ScopePairingApprove        Scope = "pairing.approve"
	ScopePairingReject         Scope = "pairing.reject"
	ScopePairingRead           Scope = "pairing.read"
	ScopeAttachmentUpload      Scope = "attachment.upload"
	ScopeAttachmentRead        Scope = "attachment.read"
	ScopeMessageRead           Scope = "message.read"
	ScopePeerDescribe          Scope = "peer.describe"
	ScopeConversationSubscribe Scope = "conversation.subscribe"
	ScopeBindingRead           Scope = "binding.read"
	ScopeBindingWrite          Scope = "binding.write"
	ScopeLinkRead              Scope = "link.read"
	ScopeLinkWrite             Scope = "link.write"
	ScopeGovernanceRead        Scope = "governance.read"
	ScopeGovernanceWrite       Scope = "governance.write"
	ScopeHealthRead            Scope = "health.read"
	ScopeHealthWrite           Scope = "health.write"
	ScopeAgentRead             Scope = "agent.read"
	ScopeAgentWrite            Scope = "agent.write"
	ScopeSkillRead             Scope = "skill.read"
	ScopeSkillWrite            Scope = "skill.write"
	ScopeSkillExec             Scope = "skill.exec"

	// Read-only admin scopes. They gate routes that exist ONLY on the private
	// admin listener and never mutate state.
	ScopeInviteRead       Scope = "invite.read"
	ScopeConversationRead Scope = "conversation.read"
	ScopeDeliveryRead     Scope = "delivery.read"
	ScopeAuditRead        Scope = "audit.read"
	ScopeConfigRead       Scope = "config.read"
)

// allOwnerScopes is the current single-owner capability set.
var allOwnerScopes = []Scope{
	ScopePeerInvite, ScopePeerList, ScopePeerRevoke,
	ScopeConversationInit, ScopeConversationAsk, ScopeClarificationAnswer,
	ScopePairingApprove, ScopePairingReject, ScopePairingRead,
	ScopeAttachmentUpload, ScopeAttachmentRead,
	ScopeMessageRead,
	ScopePeerDescribe,
	ScopeConversationSubscribe,
	ScopeBindingRead, ScopeBindingWrite,
	ScopeLinkRead, ScopeLinkWrite, ScopeGovernanceRead, ScopeGovernanceWrite,
	ScopeHealthRead, ScopeHealthWrite,
	ScopeAgentRead, ScopeAgentWrite,
	ScopeSkillRead, ScopeSkillWrite, ScopeSkillExec,
	ScopeInviteRead, ScopeConversationRead, ScopeDeliveryRead,
	ScopeAuditRead, ScopeConfigRead,
}

// ScopeSet is a membership set of granted scopes with O(1) lookup.
type ScopeSet map[Scope]struct{}

// NewScopeSet builds a set from the given scopes.
func NewScopeSet(scopes ...Scope) ScopeSet {
	s := make(ScopeSet, len(scopes))
	for _, sc := range scopes {
		s[sc] = struct{}{}
	}
	return s
}

// AllOwnerScopes returns a set granting every owner capability (Phase 1 token).
func AllOwnerScopes() ScopeSet { return NewScopeSet(allOwnerScopes...) }

// Has reports whether the scope is granted.
func (s ScopeSet) Has(scope Scope) bool {
	_, ok := s[scope]
	return ok
}
