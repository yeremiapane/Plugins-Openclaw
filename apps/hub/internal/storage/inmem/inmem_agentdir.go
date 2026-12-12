package inmem

import (
	"context"
	"sort"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func (s *Store) ReplaceOwnerAgents(_ context.Context, owner, runtime string, agents []domain.AgentInfo) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ownerAgents == nil {
		s.ownerAgents = map[string][]domain.AgentInfo{}
	}
	kept := []domain.AgentInfo{}
	for _, a := range s.ownerAgents[owner] {
		if a.Runtime != runtime {
			kept = append(kept, a)
		}
	}
	s.ownerAgents[owner] = append(kept, agents...)
	return nil
}

func (s *Store) ReplacePeerAgents(_ context.Context, peer string, agents []domain.AgentInfo) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.peerAgents == nil {
		s.peerAgents = map[string][]domain.AgentInfo{}
	}
	s.peerAgents[peer] = append([]domain.AgentInfo(nil), agents...)
	return nil
}

func (s *Store) ListOwnerAgents(_ context.Context, owner string) ([]domain.AgentInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]domain.AgentInfo{}, s.ownerAgents[owner]...)
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func (s *Store) ListPeerAgents(_ context.Context, owner string) (map[string][]domain.AgentInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string][]domain.AgentInfo{}
	for id, p := range s.peers {
		if p.OwnerID != owner {
			continue
		}
		if list := s.peerAgents[id]; len(list) > 0 {
			out[id] = append([]domain.AgentInfo(nil), list...)
		}
	}
	return out, nil
}
