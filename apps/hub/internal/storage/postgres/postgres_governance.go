package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func (s *Store) GetGovernance(ctx context.Context, ownerID string) (domain.Governance, error) {
	var raw []byte
	var at time.Time
	err := s.q.QueryRow(ctx, `SELECT document, updated_at FROM governance_policy WHERE owner_id=$1`, ownerID).Scan(&raw, &at)
	if err != nil {
		if errors.Is(mapErr(err), domain.ErrNotFound) {
			return domain.Governance{ApprovedSkills: []string{}, ApprovedModels: []string{}}, nil
		}
		return domain.Governance{}, mapErr(err)
	}
	var g domain.Governance
	if err := json.Unmarshal(raw, &g); err != nil {
		return domain.Governance{}, err
	}
	if g.ApprovedSkills == nil {
		g.ApprovedSkills = []string{}
	}
	if g.ApprovedModels == nil {
		g.ApprovedModels = []string{}
	}
	g.UpdatedAt = at
	return g, nil
}

func (s *Store) PutGovernance(ctx context.Context, ownerID string, g domain.Governance) error {
	raw, err := json.Marshal(g)
	if err != nil {
		return err
	}
	_, err = s.q.Exec(ctx, `INSERT INTO governance_policy (owner_id, document, updated_at) VALUES ($1,$2::jsonb,$3)
 ON CONFLICT (owner_id) DO UPDATE SET document=EXCLUDED.document, updated_at=EXCLUDED.updated_at`, ownerID, string(raw), g.UpdatedAt)
	return mapErr(err)
}

func (s *Store) PurgeAuditBefore(ctx context.Context, cutoff time.Time) (int, error) {
	tag, err := s.q.Exec(ctx, `DELETE FROM audit_events WHERE happened_at < $1`, cutoff)
	if err != nil {
		return 0, mapErr(err)
	}
	return int(tag.RowsAffected()), nil
}

// RedactMessagesBefore only touches messages of closed or expired conversations,
// so nothing that is still being delivered or waited on loses its text.
func (s *Store) RedactMessagesBefore(ctx context.Context, ownerID string, cutoff time.Time) (int, error) {
	marker, _ := json.Marshal(map[string]string{"text": domain.RetentionMarker})
	tag, err := s.q.Exec(ctx, `UPDATE messages m SET body_json=$3::jsonb
  FROM conversations c
 WHERE c.id = m.conversation_id AND c.owner_id=$1 AND c.status IN ('closed','expired')
   AND m.created_at < $2 AND m.body_json <> $3::jsonb`, ownerID, cutoff, string(marker))
	if err != nil {
		return 0, mapErr(err)
	}
	// The list label is the start of the first question. Clear it with the bodies.
	if _, err := s.q.Exec(ctx, `UPDATE conversations SET topic_key=$3
 WHERE owner_id=$1 AND status IN ('closed','expired') AND created_at < $2
   AND topic_key <> '' AND topic_key <> $3`, ownerID, cutoff, domain.RetentionMarker); err != nil {
		return 0, mapErr(err)
	}
	return int(tag.RowsAffected()), nil
}
