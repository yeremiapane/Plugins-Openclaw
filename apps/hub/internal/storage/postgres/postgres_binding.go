package postgres

import (
	"context"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func (s *Store) PutBinding(ctx context.Context, b domain.Binding) error {
	_, err := s.q.Exec(ctx,
		`INSERT INTO agent_bindings (id, owner_id, agent_id, peer_id, created_at)
		 VALUES ($1,$2,$3,$4,$5) ON CONFLICT (owner_id, agent_id, peer_id) DO NOTHING`,
		b.ID, b.OwnerID, b.AgentID, b.PeerID, b.CreatedAt)
	return mapErr(err)
}

func (s *Store) DeleteBinding(ctx context.Context, owner, agent, peer string) (bool, error) {
	tag, err := s.q.Exec(ctx,
		`DELETE FROM agent_bindings WHERE owner_id=$1 AND agent_id=$2 AND peer_id=$3`, owner, agent, peer)
	if err != nil {
		return false, mapErr(err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *Store) ListBindings(ctx context.Context, owner string) ([]domain.Binding, error) {
	rows, err := s.q.Query(ctx,
		`SELECT id, owner_id, agent_id, peer_id, created_at FROM agent_bindings WHERE owner_id=$1 ORDER BY created_at, id`, owner)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	out := []domain.Binding{}
	for rows.Next() {
		var b domain.Binding
		if err := rows.Scan(&b.ID, &b.OwnerID, &b.AgentID, &b.PeerID, &b.CreatedAt); err != nil {
			return nil, mapErr(err)
		}
		out = append(out, b)
	}
	return out, mapErr(rows.Err())
}

func (s *Store) HasBinding(ctx context.Context, owner, agent, peer string) (bool, error) {
	var n int
	err := s.q.QueryRow(ctx,
		`SELECT count(*) FROM agent_bindings WHERE owner_id=$1 AND agent_id=$2 AND peer_id=$3`, owner, agent, peer).Scan(&n)
	return n > 0, mapErr(err)
}
