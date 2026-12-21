package inmem

import (
	"context"
	"sort"

	"github.com/openclaw/superlink/hub/internal/domain"
)

type linkConvRow struct {
	owner string
	lc    domain.LinkConversation
}

func linkKey(owner, id string) string { return owner + "|" + id }

func (s *Store) PutLink(_ context.Context, ownerID string, l domain.PeerLink) (domain.PeerLink, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.links == nil {
		s.links = map[string]domain.PeerLink{}
	}
	k := linkKey(ownerID, l.ID)
	if cur, ok := s.links[k]; ok {
		cur.Direction, cur.UpdatedAt = l.Direction, l.UpdatedAt
		s.links[k] = cur
		return cur, nil
	}
	s.links[k] = l
	return l, nil
}

func (s *Store) SetLinkPolicy(_ context.Context, ownerID, id string, p domain.LinkPolicy) (domain.PeerLink, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := linkKey(ownerID, id)
	l, ok := s.links[k]
	if !ok {
		return domain.PeerLink{}, domain.ErrNotFound
	}
	l.Policy = p
	s.links[k] = l
	return l, nil
}

func (s *Store) GetLinkBetween(_ context.Context, ownerID, x, y string) (domain.PeerLink, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, l := range s.links {
		if k == linkKey(ownerID, l.ID) && ((l.PeerA == x && l.PeerB == y) || (l.PeerA == y && l.PeerB == x)) {
			return l, nil
		}
	}
	return domain.PeerLink{}, domain.ErrNotFound
}

func (s *Store) sortedLinks(ownerID string, keep func(domain.PeerLink) bool) []domain.PeerLink {
	out := []domain.PeerLink{}
	for k, l := range s.links {
		if k == linkKey(ownerID, l.ID) && keep(l) {
			out = append(out, l)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func (s *Store) ListLinks(_ context.Context, ownerID string) ([]domain.PeerLink, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sortedLinks(ownerID, func(domain.PeerLink) bool { return true }), nil
}

func (s *Store) ListLinksForPeer(_ context.Context, ownerID, peerID string) ([]domain.PeerLink, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sortedLinks(ownerID, func(l domain.PeerLink) bool { return l.PeerA == peerID || l.PeerB == peerID }), nil
}

func (s *Store) DeleteLink(_ context.Context, ownerID, id string) (domain.PeerLink, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := linkKey(ownerID, id)
	l, ok := s.links[k]
	delete(s.links, k)
	return l, ok, nil
}

func (s *Store) PutLinkConversation(_ context.Context, ownerID string, lc domain.LinkConversation) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.linkConvs == nil {
		s.linkConvs = map[string]linkConvRow{}
	}
	s.linkConvs[lc.ConversationID] = linkConvRow{owner: ownerID, lc: lc}
	return nil
}

func (s *Store) GetLinkConversation(_ context.Context, ownerID, conversationID string) (domain.LinkConversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, ok := s.linkConvs[conversationID]
	if !ok || row.owner != ownerID {
		return domain.LinkConversation{}, domain.ErrNotFound
	}
	return row.lc, nil
}

func (s *Store) ListLinkConversations(_ context.Context, ownerID, fromPeerID string, limit int) ([]domain.LinkConversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []domain.LinkConversation{}
	for _, row := range s.linkConvs {
		if row.owner == ownerID && row.lc.FromPeerID == fromPeerID {
			out = append(out, row.lc)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ConversationID > out[j].ConversationID
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

// dropLinksForPeer is called with s.mu held: a purged peer leaves no link behind.
func (s *Store) dropLinksForPeer(peerID string) {
	for k, l := range s.links {
		if l.PeerA == peerID || l.PeerB == peerID {
			delete(s.links, k)
		}
	}
	for id, row := range s.linkConvs {
		if row.lc.FromPeerID == peerID || row.lc.ToPeerID == peerID {
			delete(s.linkConvs, id)
		}
	}
}
