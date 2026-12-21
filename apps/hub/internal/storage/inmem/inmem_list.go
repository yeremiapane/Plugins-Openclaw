package inmem

import (
	"context"
	"sort"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// This file holds the read-only listing queries used by the admin API. Every
// method takes the store lock, copies matches, and returns a newest-first
// keyset page identical in semantics to the PostgreSQL implementation.

// keyed is a row reduced to its keyset position.
type keyed[T any] struct {
	at  time.Time
	id  string
	row T
}

// newestFirstPage sorts by (at DESC, id DESC), drops everything at or before
// the cursor, and truncates to the page limit.
func newestFirstPage[T any](rows []keyed[T], page domain.Page) []T {
	sort.Slice(rows, func(i, j int) bool {
		if !rows[i].at.Equal(rows[j].at) {
			return rows[i].at.After(rows[j].at)
		}
		return rows[i].id > rows[j].id
	})
	limit := page.EffectiveLimit()
	out := make([]T, 0, limit)
	for _, r := range rows {
		if page.Before != nil && !page.Before.After(r.at, r.id) {
			continue
		}
		out = append(out, r.row)
		if len(out) == limit {
			break
		}
	}
	return out
}

func (s *Store) ListInvitesByOwner(_ context.Context, ownerID string, page domain.Page) ([]domain.Invite, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var rows []keyed[domain.Invite]
	for _, inv := range s.invites {
		if inv.OwnerID == ownerID {
			rows = append(rows, keyed[domain.Invite]{inv.CreatedAt, inv.ID, inv})
		}
	}
	return newestFirstPage(rows, page), nil
}

func (s *Store) ListConversationsByOwner(_ context.Context, ownerID string, f domain.ConversationFilter) ([]domain.Conversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var rows []keyed[domain.Conversation]
	for _, c := range s.conversations {
		if c.OwnerID != ownerID {
			continue
		}
		if f.PeerID != "" && c.PeerID != f.PeerID {
			continue
		}
		if f.Status != "" && c.Status != f.Status {
			continue
		}
		if f.Since != nil && c.CreatedAt.Before(*f.Since) {
			continue
		}
		if f.Until != nil && !c.CreatedAt.Before(*f.Until) {
			continue
		}
		if f.PeerID == "" {
			if peer, ok := s.peers[c.PeerID]; ok && peer.Status == domain.PeerRevoked {
				continue
			}
		}
		rows = append(rows, keyed[domain.Conversation]{c.CreatedAt, c.ID, c})
	}
	return newestFirstPage(rows, f.Page), nil
}

func (s *Store) CountConversationsByPeer(_ context.Context, ownerID, peerID string) (domain.ConversationCounts, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := domain.ConversationCounts{ByStatus: map[domain.ConversationStatus]int{}}
	for _, c := range s.conversations {
		if c.OwnerID != ownerID || c.PeerID != peerID {
			continue
		}
		out.ByStatus[c.Status]++
		out.Total++
		if out.LastActivityAt == nil || c.LastActivityAt.After(*out.LastActivityAt) {
			at := c.LastActivityAt
			out.LastActivityAt = &at
		}
	}
	return out, nil
}

func (s *Store) ListDeliveriesByOwner(_ context.Context, ownerID string, f domain.DeliveryFilter) ([]domain.Delivery, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var rows []keyed[domain.Delivery]
	for _, d := range s.deliveries {
		peer, ok := s.peers[d.TargetPeerID]
		if !ok || peer.OwnerID != ownerID {
			continue
		}
		if f.PeerID != "" && d.TargetPeerID != f.PeerID {
			continue
		}
		if f.State != "" && d.State != f.State {
			continue
		}
		if f.QuarantinedOnly && !d.Quarantined {
			continue
		}
		if f.Since != nil && d.CreatedAt.Before(*f.Since) {
			continue
		}
		if f.Until != nil && !d.CreatedAt.Before(*f.Until) {
			continue
		}
		if f.PeerID == "" && peer.Status == domain.PeerRevoked {
			continue
		}
		rows = append(rows, keyed[domain.Delivery]{d.CreatedAt, d.ID, d})
	}
	return newestFirstPage(rows, f.Page), nil
}

func (s *Store) List(_ context.Context, f domain.AuditFilter) ([]domain.AuditEvent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var rows []keyed[domain.AuditEvent]
	for _, e := range s.audits {
		if f.PeerID != "" && e.ActorID != f.PeerID && (e.TargetID == nil || *e.TargetID != f.PeerID) {
			continue
		}
		if f.ActorID != "" && e.ActorID != f.ActorID {
			continue
		}
		if f.Action != "" && e.Action != f.Action {
			continue
		}
		if f.Decision != "" && e.Decision != f.Decision {
			continue
		}
		if f.Target != "" && (e.TargetID == nil || *e.TargetID != f.Target) {
			continue
		}
		if f.Since != nil && e.HappenedAt.Before(*f.Since) {
			continue
		}
		if f.Until != nil && !e.HappenedAt.Before(*f.Until) {
			continue
		}
		if f.PeerID == "" && auditTouchesRevoked(s, e) {
			continue
		}
		rows = append(rows, keyed[domain.AuditEvent]{e.HappenedAt, e.ID, e})
	}
	return newestFirstPage(rows, f.Page), nil
}

func auditTouchesRevoked(s *Store, event domain.AuditEvent) bool {
	if peer, ok := s.peers[event.ActorID]; ok && peer.Status == domain.PeerRevoked {
		return true
	}
	if event.TargetID != nil {
		if peer, ok := s.peers[*event.TargetID]; ok && peer.Status == domain.PeerRevoked {
			return true
		}
	}
	return false
}
