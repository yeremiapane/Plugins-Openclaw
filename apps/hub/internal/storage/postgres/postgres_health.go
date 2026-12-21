package postgres

import (
	"context"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

const healthCols = `id, peer_id, key, kind, severity, subject, code, message, first_seen, last_seen, resolved_at, acked_at`

func (s *Store) ReplaceHealth(ctx context.Context, ownerID, peerID string, issues []domain.HealthIssue, now time.Time) error {
	run := func(q querier) error {
		keys := make([]string, 0, len(issues))
		for _, in := range issues {
			keys = append(keys, in.Key)
			if _, err := q.Exec(ctx, `INSERT INTO health_issues
 (id, owner_id, peer_id, key, kind, severity, subject, code, message, first_seen, last_seen)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
 ON CONFLICT (owner_id, peer_id, key) DO UPDATE SET
  kind=EXCLUDED.kind, severity=EXCLUDED.severity, subject=EXCLUDED.subject,
  code=EXCLUDED.code, message=EXCLUDED.message, last_seen=EXCLUDED.last_seen,
  first_seen = CASE WHEN health_issues.resolved_at IS NOT NULL THEN EXCLUDED.first_seen ELSE health_issues.first_seen END,
  acked_at = CASE
    WHEN health_issues.resolved_at IS NOT NULL THEN NULL
    WHEN EXCLUDED.severity = 'error' AND health_issues.severity <> 'error' THEN NULL
    ELSE health_issues.acked_at END,
  resolved_at = NULL`,
				domain.HealthIssueID(ownerID, peerID, in.Key), ownerID, peerID, in.Key, in.Kind, in.Severity,
				in.Subject, in.Code, in.Message, now); err != nil {
				return err
			}
		}
		_, err := q.Exec(ctx, `UPDATE health_issues SET resolved_at=$3
 WHERE owner_id=$1 AND peer_id=$2 AND resolved_at IS NULL AND key <> ALL($4::text[])`,
			ownerID, peerID, now, keys)
		return err
	}
	if s.pool == nil {
		return mapErr(run(s.q))
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return mapErr(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := run(tx); err != nil {
		return mapErr(err)
	}
	return mapErr(tx.Commit(ctx))
}

func scanHealth(row interface{ Scan(...any) error }) (domain.HealthIssue, error) {
	var h domain.HealthIssue
	err := row.Scan(&h.ID, &h.PeerID, &h.Key, &h.Kind, &h.Severity, &h.Subject, &h.Code, &h.Message,
		&h.FirstSeen, &h.LastSeen, &h.ResolvedAt, &h.AckedAt)
	return h, err
}

func (s *Store) ListHealth(ctx context.Context, ownerID string, resolvedSince time.Time) ([]domain.HealthIssue, error) {
	rows, err := s.q.Query(ctx, `SELECT `+healthCols+` FROM health_issues
 WHERE owner_id=$1 AND (resolved_at IS NULL OR resolved_at > $2) ORDER BY last_seen DESC, id`, ownerID, resolvedSince)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	out := []domain.HealthIssue{}
	for rows.Next() {
		h, err := scanHealth(rows)
		if err != nil {
			return nil, mapErr(err)
		}
		out = append(out, h)
	}
	return out, mapErr(rows.Err())
}

func (s *Store) AckHealth(ctx context.Context, ownerID, id string, now time.Time) (domain.HealthIssue, error) {
	h, err := scanHealth(s.q.QueryRow(ctx, `UPDATE health_issues SET acked_at=COALESCE(acked_at,$3)
 WHERE owner_id=$1 AND id=$2 AND resolved_at IS NULL RETURNING `+healthCols, ownerID, id, now))
	return h, mapErr(err)
}

func (s *Store) PruneHealth(ctx context.Context, ownerID string, before time.Time) error {
	_, err := s.q.Exec(ctx, `DELETE FROM health_issues WHERE owner_id=$1 AND resolved_at IS NOT NULL AND resolved_at < $2`, ownerID, before)
	return mapErr(err)
}
