package inmem

import (
	"context"
	"encoding/json"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func (s *Store) GetGovernance(_ context.Context, ownerID string) (domain.Governance, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	g, ok := s.govs[ownerID]
	if !ok {
		return domain.Governance{ApprovedSkills: []string{}, ApprovedModels: []string{}}, nil
	}
	return g, nil
}

func (s *Store) PutGovernance(_ context.Context, ownerID string, g domain.Governance) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.govs == nil {
		s.govs = map[string]domain.Governance{}
	}
	s.govs[ownerID] = g
	return nil
}

func (s *Store) PurgeAuditBefore(_ context.Context, cutoff time.Time) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := s.audits[:0:0]
	for _, e := range s.audits {
		if !e.HappenedAt.Before(cutoff) {
			kept = append(kept, e)
		}
	}
	n := len(s.audits) - len(kept)
	s.audits = kept
	return n, nil
}

func (s *Store) RedactMessagesBefore(_ context.Context, ownerID string, cutoff time.Time) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	marker, _ := json.Marshal(map[string]string{"text": domain.RetentionMarker})
	n := 0
	for id, m := range s.messages {
		c, ok := s.conversations[m.ConversationID]
		if !ok || c.OwnerID != ownerID || !m.CreatedAt.Before(cutoff) {
			continue
		}
		if c.Status != domain.ConversationClosed && c.Status != domain.ConversationExpired {
			continue
		}
		if string(m.BodyJSON) == string(marker) {
			continue
		}
		m.BodyJSON = marker
		s.messages[id] = m
		n++
	}
	for id, c := range s.conversations {
		if c.OwnerID != ownerID || (c.Status != domain.ConversationClosed && c.Status != domain.ConversationExpired) {
			continue
		}
		if !c.CreatedAt.Before(cutoff) || c.TopicKey == "" || c.TopicKey == domain.RetentionMarker {
			continue
		}
		c.TopicKey = domain.RetentionMarker
		s.conversations[id] = c
	}
	return n, nil
}
