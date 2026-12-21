package inmem

import (
	"context"
	"sort"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func (s *Store) CreateSkillCommand(_ context.Context, c domain.SkillCommand) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.skillCmds == nil {
		s.skillCmds = map[string]domain.SkillCommand{}
	}
	s.skillCmds[c.ID] = c
	return nil
}

func (s *Store) ExpireSkillCommands(_ context.Context, now time.Time) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for id, c := range s.skillCmds {
		if (c.Status == domain.SkillPending || c.Status == domain.SkillClaimed) && now.Sub(c.CreatedAt) > domain.SkillCommandTTL {
			c.Status, c.Content, c.UpdatedAt = domain.SkillExpired, "", now
			s.skillCmds[id] = c
			n++
		}
	}
	return n, nil
}

func (s *Store) ClaimSkillCommands(_ context.Context, owner, peer, runtime string, now time.Time) ([]domain.SkillCommand, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []domain.SkillCommand
	for id, c := range s.skillCmds {
		if c.OwnerID != owner || c.PeerID != peer || c.Runtime != runtime {
			continue
		}
		if (c.Status == domain.SkillPending || c.Status == domain.SkillClaimed) && now.Sub(c.CreatedAt) > domain.SkillCommandTTL {
			c.Status, c.Content, c.UpdatedAt = domain.SkillExpired, "", now
			s.skillCmds[id] = c
			continue
		}
		// A claim whose response was lost is invisible until the lease ends, then the same caller can take it again.
		if c.Status == domain.SkillClaimed && now.Sub(c.UpdatedAt) >= domain.SkillClaimLease {
			c.UpdatedAt = now
			s.skillCmds[id] = c
			out = append(out, c)
			continue
		}
		if c.Status != domain.SkillPending {
			continue
		}
		c.Status, c.UpdatedAt = domain.SkillClaimed, now
		s.skillCmds[id] = c
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (s *Store) FinishSkillCommand(_ context.Context, owner, peer, id string, ok bool, message, result string, now time.Time) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, found := s.skillCmds[id]
	if !found || c.OwnerID != owner || c.PeerID != peer || c.Status != domain.SkillClaimed {
		return false, nil
	}
	c.Status, c.Message, c.UpdatedAt, c.Content = domain.SkillDone, message, now, ""
	if ok && domain.SkillOpReturnsResult(c.Op) {
		c.Content = result
	}
	if !ok {
		c.Status = domain.SkillFailed
	}
	s.skillCmds[id] = c
	return true, nil
}

func (s *Store) ListSkillCommands(_ context.Context, owner string, limit int) ([]domain.SkillCommand, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	var out []domain.SkillCommand
	for _, c := range s.skillCmds {
		if c.OwnerID == owner {
			if !domain.SkillOpReturnsResult(c.Op) || now.Sub(c.UpdatedAt) > domain.SkillResultTTL {
				c.Content = ""
			}
			out = append(out, c)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}
