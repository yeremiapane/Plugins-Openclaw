// Package inmem is an in-memory implementation of the domain storage contracts.
// It is intended for unit tests in this and later waves. All operations are
// guarded by a mutex and are therefore safe for concurrent use. The
// single-use invite redeem and the two-party activation are genuinely atomic.
//
// WithTx serialises transactions and snapshots state so a returning error rolls
// back any mutations fn made. It is a test double, not a production store.
package inmem

import (
	"context"
	"encoding/hex"
	"fmt"
	"sort"
	"sync"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// Store is the in-memory domain.Store implementation.
type Store struct {
	mu   sync.Mutex
	txMu sync.Mutex

	owners        map[string]domain.Owner
	ownerKeys     map[string]domain.OwnerKey // key id -> key
	ownerActive   map[string]string          // owner id -> active key id
	ownerKeyByFP  map[string]string          // "ownerID|fingerprint" -> key id
	invites       map[string]domain.Invite
	invitesByHash map[string]string // hex(token_hash) -> invite id
	peers         map[string]domain.Peer
	pairings      map[string]domain.Pairing
	approvals     map[string]domain.PairingApproval
	approvalIdx   map[string]struct{} // "pairingID|ACTOR" -> present
	conversations map[string]domain.Conversation
	convByContext map[string]string // "peerID|ctx" -> conversation id
	turns         map[string]domain.Turn
	messages      map[string]domain.Message
	msgIdemIdx    map[string]string // "convID|idemKey" -> message id
	deliveries    map[string]domain.Delivery
	audits        []domain.AuditEvent
	guardNonces   map[string]time.Time
	attachments   map[string]domain.Attachment
	bindings      map[string]domain.Binding
	ownerAgents   map[string][]domain.AgentInfo
	peerAgents    map[string][]domain.AgentInfo
	skillCmds     map[string]domain.SkillCommand
	skillPkgs     map[string]domain.SkillPackage
	health        map[string]healthRow
	links         map[string]domain.PeerLink   // key: owner|id
	linkConvs     map[string]linkConvRow       // key: conversation id
	govs          map[string]domain.Governance // key: owner id
}

// New returns an empty in-memory store.
func New() *Store {
	return &Store{
		owners:        map[string]domain.Owner{},
		ownerKeys:     map[string]domain.OwnerKey{},
		ownerActive:   map[string]string{},
		ownerKeyByFP:  map[string]string{},
		invites:       map[string]domain.Invite{},
		invitesByHash: map[string]string{},
		peers:         map[string]domain.Peer{},
		pairings:      map[string]domain.Pairing{},
		approvals:     map[string]domain.PairingApproval{},
		approvalIdx:   map[string]struct{}{},
		conversations: map[string]domain.Conversation{},
		convByContext: map[string]string{},
		turns:         map[string]domain.Turn{},
		messages:      map[string]domain.Message{},
		msgIdemIdx:    map[string]string{},
		deliveries:    map[string]domain.Delivery{},
		guardNonces:   map[string]time.Time{},
		attachments:   map[string]domain.Attachment{},
	}
}

// Compile-time assertion that Store satisfies every contract.
var _ domain.Store = (*Store)(nil)

// --- Store aggregate ---

func (s *Store) Owners() domain.OwnerRepo               { return s }
func (s *Store) Invites() domain.InviteRepo             { return s }
func (s *Store) Peers() domain.PeerRepo                 { return s }
func (s *Store) Pairings() domain.PairingRepo           { return s }
func (s *Store) Conversations() domain.ConversationRepo { return s }
func (s *Store) Turns() domain.TurnRepo                 { return s }
func (s *Store) Messages() domain.MessageRepo           { return s }
func (s *Store) Deliveries() domain.DeliveryRepo        { return s }
func (s *Store) Audit() domain.AuditRepo                { return s }
func (s *Store) GuardNonces() domain.GuardNonceRepo     { return s }
func (s *Store) Attachments() domain.AttachmentRepo     { return s }

func (s *Store) Ping(context.Context) error { return nil }
func (s *Store) Close() error               { return nil }

// WithTx serialises transactions and rolls back on error via a snapshot.
func (s *Store) WithTx(ctx context.Context, fn func(ctx context.Context, tx domain.Store) error) error {
	s.txMu.Lock()
	defer s.txMu.Unlock()

	s.mu.Lock()
	snap := s.snapshot()
	s.mu.Unlock()

	if err := fn(ctx, s); err != nil {
		s.mu.Lock()
		s.restore(snap)
		s.mu.Unlock()
		return err
	}
	return nil
}

// --- OwnerRepo ---

func (s *Store) CreateOwner(_ context.Context, o domain.Owner) (domain.Owner, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.owners[o.ID]; ok {
		return domain.Owner{}, fmt.Errorf("owner %s: %w", o.ID, domain.ErrConflict)
	}
	s.owners[o.ID] = o
	return o, nil
}

func (s *Store) GetOwner(_ context.Context, id string) (domain.Owner, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	o, ok := s.owners[id]
	if !ok {
		return domain.Owner{}, fmt.Errorf("owner %s: %w", id, domain.ErrNotFound)
	}
	return o, nil
}

// AddOwnerKey stores an owner key, retiring any prior active key when the new
// one is active so at most one key per owner is active.
func (s *Store) AddOwnerKey(_ context.Context, k domain.OwnerKey) (domain.OwnerKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.ownerKeys[k.ID]; ok {
		return domain.OwnerKey{}, fmt.Errorf("owner key %s: %w", k.ID, domain.ErrConflict)
	}
	fpKey := k.OwnerID + "|" + k.KeyFingerprint
	if _, ok := s.ownerKeyByFP[fpKey]; ok {
		return domain.OwnerKey{}, fmt.Errorf("owner key (owner,fingerprint): %w", domain.ErrConflict)
	}
	if k.Active {
		if prevID, ok := s.ownerActive[k.OwnerID]; ok {
			prev := s.ownerKeys[prevID]
			prev.Active = false
			retired := k.CreatedAt
			prev.RetiredAt = &retired
			s.ownerKeys[prevID] = prev
		}
		s.ownerActive[k.OwnerID] = k.ID
	}
	s.ownerKeys[k.ID] = k
	s.ownerKeyByFP[fpKey] = k.ID
	return k, nil
}

// ActivateOwnerKey re-enables a stored fingerprint and retires whichever other
// key is active. The row is not inserted here; a missing fingerprint is not found.
func (s *Store) ActivateOwnerKey(_ context.Context, ownerID, fingerprint string, at time.Time) (domain.OwnerKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.ownerKeyByFP[ownerID+"|"+fingerprint]
	if !ok {
		return domain.OwnerKey{}, fmt.Errorf("owner %s key %s: %w", ownerID, fingerprint, domain.ErrNotFound)
	}
	if prevID, active := s.ownerActive[ownerID]; active && prevID != id {
		prev := s.ownerKeys[prevID]
		prev.Active = false
		retired := at
		prev.RetiredAt = &retired
		s.ownerKeys[prevID] = prev
	}
	k := s.ownerKeys[id]
	k.Active = true
	k.RetiredAt = nil
	s.ownerKeys[id] = k
	s.ownerActive[ownerID] = id
	return k, nil
}

func (s *Store) GetActiveOwnerKey(_ context.Context, ownerID string) (domain.OwnerKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.ownerActive[ownerID]
	if !ok {
		return domain.OwnerKey{}, fmt.Errorf("owner %s active key: %w", ownerID, domain.ErrNotFound)
	}
	return s.ownerKeys[id], nil
}

func (s *Store) ResolveOwnerKey(_ context.Context, ownerID, fingerprint string) (domain.OwnerKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.ownerKeyByFP[ownerID+"|"+fingerprint]
	if !ok {
		return domain.OwnerKey{}, fmt.Errorf("owner %s key %s: %w", ownerID, fingerprint, domain.ErrNotFound)
	}
	return s.ownerKeys[id], nil
}

// --- InviteRepo ---

func (s *Store) MintInvite(_ context.Context, inv domain.Invite) (domain.Invite, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.invites[inv.ID]; ok {
		return domain.Invite{}, fmt.Errorf("invite %s: %w", inv.ID, domain.ErrConflict)
	}
	h := hex.EncodeToString(inv.TokenHash)
	if _, ok := s.invitesByHash[h]; ok {
		return domain.Invite{}, fmt.Errorf("invite token hash: %w", domain.ErrConflict)
	}
	s.invites[inv.ID] = inv
	s.invitesByHash[h] = inv.ID
	return inv, nil
}

func (s *Store) GetInvite(_ context.Context, id string) (domain.Invite, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	inv, ok := s.invites[id]
	if !ok {
		return domain.Invite{}, fmt.Errorf("invite %s: %w", id, domain.ErrNotFound)
	}
	return inv, nil
}

func (s *Store) RedeemInviteAtomic(_ context.Context, tokenHash []byte, now time.Time) (domain.Invite, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	id, ok := s.invitesByHash[hex.EncodeToString(tokenHash)]
	if !ok {
		return domain.Invite{}, fmt.Errorf("invite: %w", domain.ErrNotFound)
	}
	inv := s.invites[id]
	switch {
	case inv.RevokedAt != nil:
		return domain.Invite{}, fmt.Errorf("invite %s: %w", id, domain.ErrRevoked)
	case inv.RedeemedAt != nil:
		return domain.Invite{}, fmt.Errorf("invite %s: %w", id, domain.ErrConflict)
	case !inv.ExpiresAt.IsZero() && now.After(inv.ExpiresAt):
		return domain.Invite{}, fmt.Errorf("invite %s: %w", id, domain.ErrExpired)
	}
	t := now
	inv.RedeemedAt = &t
	s.invites[id] = inv
	return inv, nil
}

func (s *Store) RevokeInvite(_ context.Context, id string, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	inv, ok := s.invites[id]
	if !ok {
		return fmt.Errorf("invite %s: %w", id, domain.ErrNotFound)
	}
	if inv.RedeemedAt != nil {
		return fmt.Errorf("invite %s already redeemed: %w", id, domain.ErrInvalidState)
	}
	t := now
	inv.RevokedAt = &t
	s.invites[id] = inv
	return nil
}

// --- PeerRepo ---

func (s *Store) CreatePeer(_ context.Context, p domain.Peer) (domain.Peer, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.peers[p.ID]; ok {
		return domain.Peer{}, fmt.Errorf("peer %s: %w", p.ID, domain.ErrConflict)
	}
	s.peers[p.ID] = p
	return p, nil
}

func (s *Store) GetPeer(_ context.Context, id string) (domain.Peer, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.peers[id]
	if !ok {
		return domain.Peer{}, fmt.Errorf("peer %s: %w", id, domain.ErrNotFound)
	}
	return p, nil
}

func (s *Store) ListPeersByOwner(_ context.Context, ownerID string, statuses ...domain.PeerStatus) ([]domain.Peer, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	want := map[domain.PeerStatus]struct{}{}
	for _, st := range statuses {
		want[st] = struct{}{}
	}
	var out []domain.Peer
	for _, p := range s.peers {
		if p.OwnerID != ownerID {
			continue
		}
		if len(want) > 0 {
			if _, ok := want[p.Status]; !ok {
				continue
			}
		}
		out = append(out, p)
	}
	return out, nil
}

func (s *Store) UpdatePeerStatus(_ context.Context, id string, status domain.PeerStatus) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.peers[id]
	if !ok {
		return fmt.Errorf("peer %s: %w", id, domain.ErrNotFound)
	}
	if p.Status == domain.PeerRevoked {
		return fmt.Errorf("peer %s: %w", id, domain.ErrInvalidState)
	}
	p.Status = status
	s.peers[id] = p
	return nil
}

func (s *Store) SetLastSeen(_ context.Context, id string, at time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.peers[id]
	if !ok {
		return fmt.Errorf("peer %s: %w", id, domain.ErrNotFound)
	}
	t := at
	p.LastSeenAt = &t
	s.peers[id] = p
	return nil
}

func (s *Store) PurgeRevokedPeer(_ context.Context, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	peer, ok := s.peers[id]
	if !ok {
		return fmt.Errorf("peer %s: %w", id, domain.ErrNotFound)
	}
	if peer.Status != domain.PeerRevoked {
		return fmt.Errorf("peer %s: %w", id, domain.ErrInvalidState)
	}
	convs := map[string]struct{}{}
	for cid, conv := range s.conversations {
		if conv.PeerID == id {
			convs[cid] = struct{}{}
			delete(s.conversations, cid)
		}
	}
	for key, cid := range s.convByContext {
		if _, ok := convs[cid]; ok {
			delete(s.convByContext, key)
		}
	}
	msgs := map[string]struct{}{}
	for mid, msg := range s.messages {
		if _, ok := convs[msg.ConversationID]; ok {
			msgs[mid] = struct{}{}
			delete(s.messages, mid)
		}
	}
	for key, mid := range s.msgIdemIdx {
		if _, ok := msgs[mid]; ok {
			delete(s.msgIdemIdx, key)
		}
	}
	for tid, turn := range s.turns {
		if _, ok := convs[turn.ConversationID]; ok {
			delete(s.turns, tid)
		}
	}
	for did, delivery := range s.deliveries {
		if _, ok := msgs[delivery.MessageID]; ok || delivery.TargetPeerID == id {
			delete(s.deliveries, did)
		}
	}
	for aid, attachment := range s.attachments {
		if attachment.PeerID == id {
			delete(s.attachments, aid)
		}
	}
	for pid, pairing := range s.pairings {
		if pairing.ProposedPeerID == id {
			delete(s.pairings, pid)
		}
	}
	for aid, approval := range s.approvals {
		if approval.PeerID == id {
			delete(s.approvals, aid)
			delete(s.approvalIdx, approval.PairingID+"|"+string(approval.ActorSide))
		}
	}
	s.dropBindingsForPeer(id)
	s.dropLinksForPeer(id)
	delete(s.peerAgents, id)
	for cid, cmd := range s.skillCmds {
		if cmd.PeerID == id {
			delete(s.skillCmds, cid)
		}
	}
	for hid, row := range s.health {
		if row.issue.PeerID == id {
			delete(s.health, hid)
		}
	}
	delete(s.peers, id)
	return nil
}

func (s *Store) RevokePeer(_ context.Context, id string, at time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.peers[id]
	if !ok {
		return fmt.Errorf("peer %s: %w", id, domain.ErrNotFound)
	}
	t := at
	p.Status = domain.PeerRevoked
	p.RevokedAt = &t
	p.PublicKey = make([]byte, 32)
	s.peers[id] = p
	for pid, pairing := range s.pairings {
		if pairing.ProposedPeerID != id || pairing.State.Terminal() {
			continue
		}
		pairing.State = domain.PairingRevoked
		pairing.RevokedAt = &t
		s.pairings[pid] = pairing
	}
	for cid, cmd := range s.skillCmds {
		if cmd.PeerID != id {
			continue
		}
		if cmd.Status != domain.SkillPending && cmd.Status != domain.SkillClaimed {
			continue
		}
		cmd.Status, cmd.Content, cmd.UpdatedAt = domain.SkillExpired, "", at
		s.skillCmds[cid] = cmd
	}
	closed := map[string]struct{}{}
	for cid, conv := range s.conversations {
		if conv.PeerID != id {
			continue
		}
		if conv.Status == domain.ConversationActive || conv.Status == domain.ConversationWaitingClarification {
			conv.Status = domain.ConversationClosed
			s.conversations[cid] = conv
		}
		closed[cid] = struct{}{}
	}
	for tid, turn := range s.turns {
		if _, ok := closed[turn.ConversationID]; !ok {
			continue
		}
		switch turn.Status {
		case domain.TurnPending, domain.TurnActive, domain.TurnWaitingClarification:
			turn.Status = domain.TurnExpired
			s.turns[tid] = turn
		}
	}
	for did, delivery := range s.deliveries {
		if delivery.TargetPeerID != id {
			continue
		}
		if delivery.State == domain.DeliveryPending || delivery.State == domain.DeliveryInFlight {
			delivery.State = domain.DeliveryDeadLetter
			delivery.LastError = "peer_revoked"
			s.deliveries[did] = delivery
		}
	}
	return nil
}

func (s *Store) UpdatePeerDescription(_ context.Context, id string, description *string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.peers[id]
	if !ok {
		return fmt.Errorf("peer %s: %w", id, domain.ErrNotFound)
	}
	p.Description = description
	s.peers[id] = p
	return nil
}

func (s *Store) UpdatePeerDisplayName(_ context.Context, id string, name *string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.peers[id]
	if !ok {
		return fmt.Errorf("peer %s: %w", id, domain.ErrNotFound)
	}
	p.DisplayName = name
	s.peers[id] = p
	return nil
}

func (s *Store) SetPeerServiceState(_ context.Context, id string, state string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.peers[id]
	if !ok {
		return fmt.Errorf("peer %s: %w", id, domain.ErrNotFound)
	}
	p.ServiceState = state
	s.peers[id] = p
	return nil
}

func (s *Store) SetPeerAutostart(_ context.Context, id string, on bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.peers[id]
	if !ok {
		return fmt.Errorf("peer %s: %w", id, domain.ErrNotFound)
	}
	p.AutostartOff = !on
	s.peers[id] = p
	return nil
}

func (s *Store) UpdatePeerTags(_ context.Context, id string, tags []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.peers[id]
	if !ok {
		return fmt.Errorf("peer %s: %w", id, domain.ErrNotFound)
	}
	p.Tags = append([]string(nil), tags...)
	s.peers[id] = p
	return nil
}

// --- PairingRepo ---

func (s *Store) CreatePairing(_ context.Context, p domain.Pairing) (domain.Pairing, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.pairings[p.ID]; ok {
		return domain.Pairing{}, fmt.Errorf("pairing %s: %w", p.ID, domain.ErrConflict)
	}
	s.pairings[p.ID] = p
	return p, nil
}

func (s *Store) GetPairing(_ context.Context, id string) (domain.Pairing, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.pairings[id]
	if !ok {
		return domain.Pairing{}, fmt.Errorf("pairing %s: %w", id, domain.ErrNotFound)
	}
	return p, nil
}

// ListPairingsByOwner scans the pairing map for the owner's rows. O(n) time over
// all stored pairings and O(k) space for the k returned; the map is unindexed by
// owner, but the single-owner MVP keeps n small so a full scan is acceptable.
func (s *Store) ListPairingsByOwner(_ context.Context, ownerID string, nonTerminalOnly bool) ([]domain.Pairing, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []domain.Pairing
	for _, p := range s.pairings {
		if p.OwnerID != ownerID {
			continue
		}
		if nonTerminalOnly && p.State.Terminal() {
			continue
		}
		out = append(out, p)
	}
	return out, nil
}

func (s *Store) RecordApproval(_ context.Context, a domain.PairingApproval) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !a.ActorSide.Valid() {
		return fmt.Errorf("actor side %q: %w", a.ActorSide, domain.ErrValidation)
	}
	p, ok := s.pairings[a.PairingID]
	if !ok {
		return fmt.Errorf("pairing %s: %w", a.PairingID, domain.ErrNotFound)
	}
	key := a.PairingID + "|" + string(a.ActorSide)
	if _, dup := s.approvalIdx[key]; dup {
		return fmt.Errorf("approval %s %s: %w", a.PairingID, a.ActorSide, domain.ErrConflict)
	}
	s.approvals[a.ID] = a
	s.approvalIdx[key] = struct{}{}

	at := a.ApprovedAt
	switch a.ActorSide {
	case domain.ActorOwnerA:
		p.AApprovedAt = &at
		if p.State == domain.PairingPendingAApproval {
			p.State = domain.PairingMutuallyVerified
		}
	case domain.ActorOwnerB:
		p.BApprovedAt = &at
		if p.State == domain.PairingJoinRequested || p.State == domain.PairingInvited || p.State == domain.PairingPendingBApproval {
			p.State = domain.PairingPendingAApproval
		}
	}
	s.pairings[a.PairingID] = p
	return nil
}

func (s *Store) ActivateIfBothApproved(_ context.Context, pairingID string, now time.Time) (domain.Peer, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	p, ok := s.pairings[pairingID]
	if !ok {
		return domain.Peer{}, fmt.Errorf("pairing %s: %w", pairingID, domain.ErrNotFound)
	}
	switch p.State {
	case domain.PairingRejected, domain.PairingRevoked, domain.PairingExpired:
		return domain.Peer{}, fmt.Errorf("pairing %s state %s: %w", pairingID, p.State, domain.ErrInvalidState)
	case domain.PairingActive:
		return domain.Peer{}, fmt.Errorf("pairing %s already active: %w", pairingID, domain.ErrConflict)
	}
	if !p.ExpiresAt.IsZero() && now.After(p.ExpiresAt) {
		return domain.Peer{}, fmt.Errorf("pairing %s: %w", pairingID, domain.ErrExpired)
	}

	_, hasA := s.approvalIdx[pairingID+"|"+string(domain.ActorOwnerA)]
	_, hasB := s.approvalIdx[pairingID+"|"+string(domain.ActorOwnerB)]
	if !hasA || !hasB || p.AApprovedAt == nil || p.BApprovedAt == nil {
		return domain.Peer{}, fmt.Errorf("pairing %s: %w", pairingID, domain.ErrNotApproved)
	}

	peer, ok := s.peers[p.ProposedPeerID]
	if !ok {
		return domain.Peer{}, fmt.Errorf("peer %s: %w", p.ProposedPeerID, domain.ErrNotFound)
	}

	t := now
	p.State = domain.PairingActive
	p.ActivatedAt = &t
	s.pairings[pairingID] = p

	peer.Status = domain.PeerActive
	s.peers[peer.ID] = peer
	return peer, nil
}

func (s *Store) RejectPairing(_ context.Context, id string, at time.Time) error {
	return s.terminatePairing(id, at, domain.PairingRejected)
}

func (s *Store) RevokePairing(_ context.Context, id string, at time.Time) error {
	return s.terminatePairing(id, at, domain.PairingRevoked)
}

func (s *Store) terminatePairing(id string, at time.Time, state domain.PairingState) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.pairings[id]
	if !ok {
		return fmt.Errorf("pairing %s: %w", id, domain.ErrNotFound)
	}
	t := at
	p.State = state
	if state == domain.PairingRejected {
		p.RejectedAt = &t
	} else {
		p.RevokedAt = &t
	}
	s.pairings[id] = p
	return nil
}

// --- ConversationRepo ---

func (s *Store) CreateConversation(_ context.Context, c domain.Conversation) (domain.Conversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.conversations[c.ID]; ok {
		return domain.Conversation{}, fmt.Errorf("conversation %s: %w", c.ID, domain.ErrConflict)
	}
	key := c.PeerID + "|" + c.RemoteContextID
	if _, ok := s.convByContext[key]; ok {
		return domain.Conversation{}, fmt.Errorf("conversation (peer,context): %w", domain.ErrConflict)
	}
	s.conversations[c.ID] = c
	s.convByContext[key] = c.ID
	return c, nil
}

func (s *Store) GetConversation(_ context.Context, id string) (domain.Conversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.conversations[id]
	if !ok {
		return domain.Conversation{}, fmt.Errorf("conversation %s: %w", id, domain.ErrNotFound)
	}
	return c, nil
}

func (s *Store) GetByContext(_ context.Context, peerID, remoteContextID string) (domain.Conversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.convByContext[peerID+"|"+remoteContextID]
	if !ok {
		return domain.Conversation{}, fmt.Errorf("conversation (peer,context): %w", domain.ErrNotFound)
	}
	return s.conversations[id], nil
}

func (s *Store) UpdateStatus(_ context.Context, id string, status domain.ConversationStatus) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.conversations[id]
	if !ok {
		return fmt.Errorf("conversation %s: %w", id, domain.ErrNotFound)
	}
	c.Status = status
	s.conversations[id] = c
	return nil
}

func (s *Store) TouchActivity(_ context.Context, id string, at, expiresAt time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.conversations[id]
	if !ok {
		return fmt.Errorf("conversation %s: %w", id, domain.ErrNotFound)
	}
	c.LastActivityAt = at
	c.ExpiresAt = expiresAt
	s.conversations[id] = c
	return nil
}

func (s *Store) UpdateStatusAndActivity(_ context.Context, id string, expectedStatus, status domain.ConversationStatus, at, expiresAt time.Time) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.conversations[id]
	if !ok {
		return false, fmt.Errorf("conversation %s: %w", id, domain.ErrNotFound)
	}
	if c.Status != expectedStatus {
		return false, nil
	}
	c.Status = status
	c.LastActivityAt = at
	c.ExpiresAt = expiresAt
	s.conversations[id] = c
	return true, nil
}

func (s *Store) ExpireIfIdle(_ context.Context, id string, expectedStatus domain.ConversationStatus, cutoff time.Time) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.conversations[id]
	if !ok {
		return false, fmt.Errorf("conversation %s: %w", id, domain.ErrNotFound)
	}
	if c.Status != expectedStatus || c.LastActivityAt.After(cutoff) {
		return false, nil
	}
	c.Status = domain.ConversationExpired
	s.conversations[id] = c
	return true, nil
}

func (s *Store) DeferExpiry(_ context.Context, id string, expectedStatus domain.ConversationStatus, expiresAt time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.conversations[id]
	if !ok {
		return fmt.Errorf("conversation %s: %w", id, domain.ErrNotFound)
	}
	if c.Status == expectedStatus && expiresAt.After(c.ExpiresAt) {
		c.ExpiresAt = expiresAt
		s.conversations[id] = c
	}
	return nil
}

func (s *Store) ListExpired(_ context.Context, now time.Time, limit int) ([]domain.Conversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []domain.Conversation
	for _, c := range s.conversations {
		if c.Status != domain.ConversationActive && c.Status != domain.ConversationWaitingClarification {
			continue
		}
		if !c.ExpiresAt.IsZero() && !c.ExpiresAt.After(now) {
			out = append(out, c)
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

// --- TurnRepo ---

func (s *Store) CreateTurn(_ context.Context, t domain.Turn) (domain.Turn, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.turns[t.ID]; ok {
		return domain.Turn{}, fmt.Errorf("turn %s: %w", t.ID, domain.ErrConflict)
	}
	s.turns[t.ID] = t
	return t, nil
}

func (s *Store) GetTurn(_ context.Context, id string) (domain.Turn, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.turns[id]
	if !ok {
		return domain.Turn{}, fmt.Errorf("turn %s: %w", id, domain.ErrNotFound)
	}
	return t, nil
}

func (s *Store) UpdateTurnStatus(_ context.Context, id string, status domain.TurnStatus) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.turns[id]
	if !ok {
		return fmt.Errorf("turn %s: %w", id, domain.ErrNotFound)
	}
	t.Status = status
	s.turns[id] = t
	return nil
}

func (s *Store) UpdateActiveTurnStatusByConversation(_ context.Context, conversationID string, status domain.TurnStatus) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, t := range s.turns {
		if t.ConversationID == conversationID && t.Status == domain.TurnActive {
			t.Status = status
			s.turns[id] = t
		}
	}
	return nil
}

func (s *Store) ListStaleActive(_ context.Context, cutoff time.Time, limit int) ([]domain.Turn, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []domain.Turn
	for _, t := range s.turns {
		if t.Status != domain.TurnActive {
			continue
		}
		if !t.CreatedAt.After(cutoff) {
			out = append(out, t)
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

// --- MessageRepo ---

func (s *Store) InsertMessageIdempotent(_ context.Context, m domain.Message) (domain.Message, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := m.ConversationID + "|" + m.IdempotencyKey
	if existingID, ok := s.msgIdemIdx[key]; ok {
		return s.messages[existingID], false, nil
	}
	if _, ok := s.messages[m.ID]; ok {
		return domain.Message{}, false, fmt.Errorf("message %s: %w", m.ID, domain.ErrConflict)
	}
	s.messages[m.ID] = m
	s.msgIdemIdx[key] = m.ID
	return m, true, nil
}

func (s *Store) GetMessage(_ context.Context, id string) (domain.Message, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.messages[id]
	if !ok {
		return domain.Message{}, fmt.Errorf("message %s: %w", id, domain.ErrNotFound)
	}
	return m, nil
}

func (s *Store) ListByConversation(_ context.Context, conversationID string) ([]domain.Message, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []domain.Message
	for _, m := range s.messages {
		if m.ConversationID == conversationID {
			out = append(out, m)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// --- DeliveryRepo ---

// Canonical exec-state strings and the ack-timeout reason. They mirror the
// delivery package's ExecState values and the deliveries.exec_state CHECK
// constraint in migrations/0003; duplicated here as literals to avoid coupling
// the storage layer to the delivery package.
const (
	deliveryExecRunning   = "RUNNING"
	deliveryExecCompleted = "COMPLETED"
	deliveryExecUnknown   = "UNKNOWN"
	reasonAckTimeout      = "ack_timeout"
)

func (s *Store) Enqueue(_ context.Context, d domain.Delivery) (domain.Delivery, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.deliveries[d.ID]; ok {
		return domain.Delivery{}, fmt.Errorf("delivery %s: %w", d.ID, domain.ErrConflict)
	}
	s.deliveries[d.ID] = d
	return d, nil
}

func (s *Store) ClaimDue(_ context.Context, now time.Time, limit int) ([]domain.Delivery, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// O(n) scan over all deliveries; acceptable for the in-memory test store
	// (the Postgres store uses an index-backed WHERE instead).
	var out []domain.Delivery
	for id, d := range s.deliveries {
		if d.State != domain.DeliveryPending || d.Quarantined {
			continue
		}
		if d.NextAttemptAt != nil && d.NextAttemptAt.After(now) {
			continue
		}
		d.State = domain.DeliveryInFlight
		s.deliveries[id] = d
		out = append(out, d)
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out, nil
}

// StampAckDeadline durably records ack_deadline_at immediately before a send
// is attempted; see domain.DeliveryRepo.StampAckDeadline for why this must
// precede MarkSent.
func (s *Store) StampAckDeadline(_ context.Context, id string, ackDeadline time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, ok := s.deliveries[id]
	if !ok {
		return fmt.Errorf("delivery %s: %w", id, domain.ErrNotFound)
	}
	t := ackDeadline
	d.AckDeadlineAt = &t
	s.deliveries[id] = d
	return nil
}

// MarkSent stamps the ack-deadline and RUNNING exec state on a sent delivery.
func (s *Store) MarkSent(_ context.Context, id string, ackDeadline time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, ok := s.deliveries[id]
	if !ok {
		return fmt.Errorf("delivery %s: %w", id, domain.ErrNotFound)
	}
	t := ackDeadline
	d.AckDeadlineAt = &t
	d.ExecState = string(deliveryExecRunning)
	s.deliveries[id] = d
	return nil
}

// ReclaimStuckInFlight returns in_flight, non-quarantined deliveries whose ack
// deadline has passed back to pending (attempt incremented, due now). O(n) scan
// over all deliveries; acceptable for the in-memory test store.
func (s *Store) ReclaimStuckInFlight(_ context.Context, now time.Time, limit int) ([]domain.Delivery, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []domain.Delivery
	for id, d := range s.deliveries {
		if d.State != domain.DeliveryInFlight || d.Quarantined {
			continue
		}
		if d.AckDeadlineAt == nil || d.AckDeadlineAt.After(now) {
			continue
		}
		t := now
		d.State = domain.DeliveryPending
		d.AttemptCount++
		d.NextAttemptAt = &t
		d.AckDeadlineAt = nil
		d.LastError = reasonAckTimeout
		s.deliveries[id] = d
		out = append(out, d)
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out, nil
}

// Quarantine durably blocks a delivery from auto-dispatch (exec UNKNOWN).
func (s *Store) Quarantine(_ context.Context, id string, reason string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, ok := s.deliveries[id]
	if !ok {
		return fmt.Errorf("delivery %s: %w", id, domain.ErrNotFound)
	}
	d.Quarantined = true
	d.ExecState = string(deliveryExecUnknown)
	if reason != "" {
		d.LastError = reason
	}
	s.deliveries[id] = d
	return nil
}

func (s *Store) Ack(_ context.Context, id string, at time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, ok := s.deliveries[id]
	if !ok {
		return fmt.Errorf("delivery %s: %w", id, domain.ErrNotFound)
	}
	t := at
	d.State = domain.DeliveryAcked
	d.AckedAt = &t
	d.ExecState = string(deliveryExecCompleted)
	d.AckDeadlineAt = nil
	s.deliveries[id] = d
	return nil
}

func (s *Store) Retry(_ context.Context, id string, nextAttemptAt time.Time, reason string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, ok := s.deliveries[id]
	if !ok {
		return fmt.Errorf("delivery %s: %w", id, domain.ErrNotFound)
	}
	t := nextAttemptAt
	d.State = domain.DeliveryPending
	d.AttemptCount++
	d.NextAttemptAt = &t
	d.LastError = reason
	s.deliveries[id] = d
	return nil
}

func (s *Store) DeadLetter(_ context.Context, id string, reason string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, ok := s.deliveries[id]
	if !ok {
		return fmt.Errorf("delivery %s: %w", id, domain.ErrNotFound)
	}
	d.State = domain.DeliveryDeadLetter
	d.LastError = reason
	s.deliveries[id] = d
	return nil
}

func (s *Store) GetDelivery(_ context.Context, id string) (domain.Delivery, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, ok := s.deliveries[id]
	if !ok {
		return domain.Delivery{}, fmt.Errorf("delivery %s: %w", id, domain.ErrNotFound)
	}
	return d, nil
}

// --- AuditRepo ---

func (s *Store) Append(_ context.Context, e domain.AuditEvent) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.audits = append(s.audits, e)
	return nil
}

// AuditLen returns the number of stored audit events (test helper).
func (s *Store) AuditLen() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.audits)
}

// ConsumeGuardNonce atomically records an unexpired nonce key. Expired entries
// are removed opportunistically so abandoned test stores remain bounded.
func (s *Store) ConsumeGuardNonce(_ context.Context, key string, now, expiresAt time.Time) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, expiry := range s.guardNonces {
		if now.After(expiry) {
			delete(s.guardNonces, k)
		}
	}
	if _, exists := s.guardNonces[key]; exists {
		return false, nil
	}
	s.guardNonces[key] = expiresAt
	return true, nil
}

// --- AttachmentRepo ---

func (s *Store) CreateAttachment(_ context.Context, a domain.Attachment) (domain.Attachment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.attachments[a.ID]; ok {
		return domain.Attachment{}, fmt.Errorf("attachment %s: %w", a.ID, domain.ErrConflict)
	}
	s.attachments[a.ID] = a
	return a, nil
}

func (s *Store) GetAttachment(_ context.Context, id string) (domain.Attachment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a, ok := s.attachments[id]
	if !ok {
		return domain.Attachment{}, fmt.Errorf("attachment %s: %w", id, domain.ErrNotFound)
	}
	return a, nil
}

func (s *Store) MarkStored(_ context.Context, id string, sha256 []byte, sizeBytes int64, expiresAt time.Time) (domain.Attachment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a, ok := s.attachments[id]
	if !ok {
		return domain.Attachment{}, fmt.Errorf("attachment %s: %w", id, domain.ErrNotFound)
	}
	a.SHA256 = sha256
	a.SizeBytes = sizeBytes
	a.Status = domain.AttachmentStored
	a.ExpiresAt = expiresAt
	s.attachments[id] = a
	return a, nil
}

// ListExpiredAttachments returns attachments (any status) whose expires_at <=
// now. O(n) scan over all attachments; acceptable for the in-memory test store.
func (s *Store) ListExpiredAttachments(_ context.Context, now time.Time, limit int) ([]domain.Attachment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []domain.Attachment
	for _, a := range s.attachments {
		if !a.ExpiresAt.IsZero() && !a.ExpiresAt.After(now) {
			out = append(out, a)
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

func (s *Store) ListPeerBlobKeys(_ context.Context, peerID string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	convs := map[string]struct{}{}
	for cid, conv := range s.conversations {
		if conv.PeerID == peerID {
			convs[cid] = struct{}{}
		}
	}
	var keys []string
	seen := map[string]struct{}{}
	for _, a := range s.attachments {
		if a.BlobKey == "" {
			continue
		}
		_, onConv := convs[a.ConversationID]
		if a.PeerID != peerID && !onConv {
			continue
		}
		if _, ok := seen[a.BlobKey]; ok {
			continue
		}
		seen[a.BlobKey] = struct{}{}
		keys = append(keys, a.BlobKey)
	}
	return keys, nil
}

func (s *Store) DeleteAttachment(_ context.Context, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.attachments[id]; !ok {
		return fmt.Errorf("attachment %s: %w", id, domain.ErrNotFound)
	}
	delete(s.attachments, id)
	return nil
}

// --- snapshot/restore for WithTx rollback ---

type snapshot struct {
	owners        map[string]domain.Owner
	ownerKeys     map[string]domain.OwnerKey
	ownerActive   map[string]string
	ownerKeyByFP  map[string]string
	invites       map[string]domain.Invite
	invitesByHash map[string]string
	peers         map[string]domain.Peer
	pairings      map[string]domain.Pairing
	approvals     map[string]domain.PairingApproval
	approvalIdx   map[string]struct{}
	conversations map[string]domain.Conversation
	convByContext map[string]string
	turns         map[string]domain.Turn
	messages      map[string]domain.Message
	msgIdemIdx    map[string]string
	deliveries    map[string]domain.Delivery
	audits        []domain.AuditEvent
	guardNonces   map[string]time.Time
	attachments   map[string]domain.Attachment
	bindings      map[string]domain.Binding
	links         map[string]domain.PeerLink
	linkConvs     map[string]linkConvRow
}

func (s *Store) snapshot() snapshot {
	return snapshot{
		owners:        cloneMap(s.owners),
		ownerKeys:     cloneMap(s.ownerKeys),
		ownerActive:   cloneMap(s.ownerActive),
		ownerKeyByFP:  cloneMap(s.ownerKeyByFP),
		invites:       cloneMap(s.invites),
		invitesByHash: cloneMap(s.invitesByHash),
		peers:         cloneMap(s.peers),
		pairings:      cloneMap(s.pairings),
		approvals:     cloneMap(s.approvals),
		approvalIdx:   cloneMap(s.approvalIdx),
		conversations: cloneMap(s.conversations),
		convByContext: cloneMap(s.convByContext),
		turns:         cloneMap(s.turns),
		messages:      cloneMap(s.messages),
		msgIdemIdx:    cloneMap(s.msgIdemIdx),
		deliveries:    cloneMap(s.deliveries),
		audits:        append([]domain.AuditEvent(nil), s.audits...),
		guardNonces:   cloneMap(s.guardNonces),
		attachments:   cloneMap(s.attachments),
		links:         cloneMap(s.links),
		linkConvs:     cloneMap(s.linkConvs),
	}
}

func (s *Store) restore(snap snapshot) {
	s.owners = snap.owners
	s.ownerKeys = snap.ownerKeys
	s.ownerActive = snap.ownerActive
	s.ownerKeyByFP = snap.ownerKeyByFP
	s.invites = snap.invites
	s.invitesByHash = snap.invitesByHash
	s.peers = snap.peers
	s.pairings = snap.pairings
	s.approvals = snap.approvals
	s.approvalIdx = snap.approvalIdx
	s.conversations = snap.conversations
	s.convByContext = snap.convByContext
	s.turns = snap.turns
	s.messages = snap.messages
	s.msgIdemIdx = snap.msgIdemIdx
	s.deliveries = snap.deliveries
	s.audits = snap.audits
	s.guardNonces = snap.guardNonces
	s.attachments = snap.attachments
	s.links = snap.links
	s.linkConvs = snap.linkConvs
}

func cloneMap[K comparable, V any](m map[K]V) map[K]V {
	out := make(map[K]V, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}
