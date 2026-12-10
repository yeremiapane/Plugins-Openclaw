package inmem

import (
	"context"
	"sort"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func bindingKey(owner, agent, peer string) string { return owner + "|" + agent + "|" + peer }

func (s *Store) PutBinding(_ context.Context, b domain.Binding) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.bindings == nil {
		s.bindings = map[string]domain.Binding{}
	}
	k := bindingKey(b.OwnerID, b.AgentID, b.PeerID)
	if _, ok := s.bindings[k]; !ok {
		s.bindings[k] = b
	}
	return nil
}

func (s *Store) DeleteBinding(_ context.Context, owner, agent, peer string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := bindingKey(owner, agent, peer)
	_, ok := s.bindings[k]
	delete(s.bindings, k)
	return ok, nil
}

func (s *Store) ListBindings(_ context.Context, owner string) ([]domain.Binding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []domain.Binding{}
	for _, b := range s.bindings {
		if b.OwnerID == owner {
			out = append(out, b)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func (s *Store) HasBinding(_ context.Context, owner, agent, peer string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.bindings[bindingKey(owner, agent, peer)]
	return ok, nil
}

// dropBindingsForPeer is called with s.mu held.
func (s *Store) dropBindingsForPeer(peerID string) {
	for k, b := range s.bindings {
		if b.PeerID == peerID {
			delete(s.bindings, k)
		}
	}
}
