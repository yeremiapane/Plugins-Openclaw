package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// LoadAdminDocument returns the panel document. ok is false when no row exists.
func (s *Store) LoadAdminDocument(ctx context.Context) ([]byte, bool, error) {
	var doc []byte
	err := s.q.QueryRow(ctx, `SELECT document FROM admin_settings WHERE id = TRUE`).Scan(&doc)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, mapErr(err)
	}
	return doc, true, nil
}

// SaveAdminDocument upserts the single panel document.
func (s *Store) SaveAdminDocument(ctx context.Context, document []byte) error {
	_, err := s.q.Exec(ctx, `
		INSERT INTO admin_settings (id, document, updated_at)
		VALUES (TRUE, $1, now())
		ON CONFLICT (id) DO UPDATE SET document = EXCLUDED.document, updated_at = now()`, document)
	return mapErr(err)
}
