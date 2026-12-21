package postgres

import (
	"context"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func (s *Store) CreateSkillPackage(ctx context.Context, p domain.SkillPackage) error {
	_, err := s.q.Exec(ctx,
		`INSERT INTO skill_packages (id, owner_id, sha256, size_bytes, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6)`,
		p.ID, p.OwnerID, p.SHA256, p.Size, p.CreatedAt, p.ExpiresAt)
	return mapErr(err)
}

func (s *Store) GetSkillPackage(ctx context.Context, id string) (domain.SkillPackage, error) {
	var p domain.SkillPackage
	err := s.q.QueryRow(ctx,
		`SELECT id, owner_id, sha256, size_bytes, created_at, expires_at FROM skill_packages WHERE id=$1`, id).
		Scan(&p.ID, &p.OwnerID, &p.SHA256, &p.Size, &p.CreatedAt, &p.ExpiresAt)
	return p, mapErr(err)
}

func (s *Store) LiveSkillPackageUsage(ctx context.Context, ownerID string, now time.Time) (int, int64, error) {
	var count int
	var total int64
	err := s.q.QueryRow(ctx,
		`SELECT count(*), COALESCE(sum(size_bytes), 0) FROM skill_packages WHERE owner_id=$1 AND expires_at > $2`,
		ownerID, now).Scan(&count, &total)
	return count, total, mapErr(err)
}

func (s *Store) DeleteExpiredSkillPackages(ctx context.Context, now time.Time) ([]string, error) {
	rows, err := s.q.Query(ctx, `DELETE FROM skill_packages WHERE expires_at <= $1 RETURNING id`, now)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, mapErr(err)
		}
		ids = append(ids, id)
	}
	return ids, mapErr(rows.Err())
}
