package inmem

import (
	"context"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func (s *Store) CreateSkillPackage(_ context.Context, p domain.SkillPackage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.skillPkgs == nil {
		s.skillPkgs = map[string]domain.SkillPackage{}
	}
	if _, dup := s.skillPkgs[p.ID]; dup {
		return domain.ErrConflict
	}
	s.skillPkgs[p.ID] = p
	return nil
}

func (s *Store) GetSkillPackage(_ context.Context, id string) (domain.SkillPackage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.skillPkgs[id]
	if !ok {
		return domain.SkillPackage{}, domain.ErrNotFound
	}
	return p, nil
}

func (s *Store) LiveSkillPackageUsage(_ context.Context, ownerID string, now time.Time) (int, int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var count int
	var total int64
	for _, p := range s.skillPkgs {
		if p.OwnerID == ownerID && p.ExpiresAt.After(now) {
			count++
			total += p.Size
		}
	}
	return count, total, nil
}

func (s *Store) DeleteExpiredSkillPackages(_ context.Context, now time.Time) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var ids []string
	for id, p := range s.skillPkgs {
		if !p.ExpiresAt.After(now) {
			ids = append(ids, id)
			delete(s.skillPkgs, id)
		}
	}
	return ids, nil
}
