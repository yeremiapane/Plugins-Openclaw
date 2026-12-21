package inmem

import (
	"context"
	"sort"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

type healthRow struct {
	owner string
	issue domain.HealthIssue
}

func (s *Store) ReplaceHealth(_ context.Context, ownerID, peerID string, issues []domain.HealthIssue, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.health == nil {
		s.health = map[string]healthRow{}
	}
	present := map[string]bool{}
	for _, in := range issues {
		id := domain.HealthIssueID(ownerID, peerID, in.Key)
		present[id] = true
		cur, had := s.health[id]
		in.ID, in.PeerID = id, peerID
		in.LastSeen = now
		in.ResolvedAt = nil
		if !had || cur.owner != ownerID || cur.issue.ResolvedAt != nil {
			in.FirstSeen, in.AckedAt = now, nil
		} else {
			in.FirstSeen, in.AckedAt = cur.issue.FirstSeen, cur.issue.AckedAt
			if in.Severity == domain.HealthError && cur.issue.Severity != domain.HealthError {
				in.AckedAt = nil
			}
		}
		s.health[id] = healthRow{owner: ownerID, issue: in}
	}
	for id, cur := range s.health {
		if cur.owner == ownerID && cur.issue.PeerID == peerID && !present[id] && cur.issue.ResolvedAt == nil {
			t := now
			cur.issue.ResolvedAt = &t
			s.health[id] = cur
		}
	}
	return nil
}

func (s *Store) ListHealth(_ context.Context, ownerID string, resolvedSince time.Time) ([]domain.HealthIssue, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []domain.HealthIssue{}
	for _, row := range s.health {
		h := row.issue
		if row.owner != ownerID {
			continue
		}
		if h.ResolvedAt == nil || h.ResolvedAt.After(resolvedSince) {
			out = append(out, h)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].LastSeen.After(out[j].LastSeen) })
	return out, nil
}

func (s *Store) AckHealth(_ context.Context, ownerID, id string, now time.Time) (domain.HealthIssue, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, ok := s.health[id]
	if !ok || row.owner != ownerID || row.issue.ResolvedAt != nil {
		return domain.HealthIssue{}, domain.ErrNotFound
	}
	if row.issue.AckedAt == nil {
		t := now
		row.issue.AckedAt = &t
		s.health[id] = row
	}
	return row.issue, nil
}

func (s *Store) PruneHealth(_ context.Context, ownerID string, before time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, row := range s.health {
		if row.owner == ownerID && row.issue.ResolvedAt != nil && row.issue.ResolvedAt.Before(before) {
			delete(s.health, id)
		}
	}
	return nil
}
