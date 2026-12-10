package postgres

import (
	"context"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func (s *Store) ReplaceOwnerAgents(ctx context.Context, owner string, agents []domain.AgentInfo) error {
	return s.replaceAgents(ctx, "owner_agents", "owner_id", owner, agents)
}

func (s *Store) ReplacePeerAgents(ctx context.Context, peer string, agents []domain.AgentInfo) error {
	return s.replaceAgents(ctx, "peer_agents", "peer_id", peer, agents)
}

// replaceAgents swaps the whole list in one transaction when the store can, so
// a reader never sees a half-written list. table and col are constants.
func (s *Store) replaceAgents(ctx context.Context, table, col, subject string, agents []domain.AgentInfo) error {
	run := func(q querier) error {
		if _, err := q.Exec(ctx, `DELETE FROM `+table+` WHERE `+col+`=$1`, subject); err != nil {
			return err
		}
		for _, a := range agents {
			if _, err := q.Exec(ctx,
				`INSERT INTO `+table+` (`+col+`, agent_id, name, description) VALUES ($1,$2,$3,$4)`,
				subject, a.ID, a.Name, a.Description); err != nil {
				return err
			}
		}
		return nil
	}
	if s.pool == nil { // already inside a transaction scope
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

func (s *Store) ListOwnerAgents(ctx context.Context, owner string) ([]domain.AgentInfo, error) {
	rows, err := s.q.Query(ctx,
		`SELECT agent_id, name, description FROM owner_agents WHERE owner_id=$1 ORDER BY agent_id`, owner)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	out := []domain.AgentInfo{}
	for rows.Next() {
		var a domain.AgentInfo
		if err := rows.Scan(&a.ID, &a.Name, &a.Description); err != nil {
			return nil, mapErr(err)
		}
		out = append(out, a)
	}
	return out, mapErr(rows.Err())
}

func (s *Store) ListPeerAgents(ctx context.Context, owner string) (map[string][]domain.AgentInfo, error) {
	rows, err := s.q.Query(ctx,
		`SELECT pa.peer_id, pa.agent_id, pa.name, pa.description
		   FROM peer_agents pa JOIN peers p ON p.id = pa.peer_id
		  WHERE p.owner_id=$1 ORDER BY pa.peer_id, pa.agent_id`, owner)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	out := map[string][]domain.AgentInfo{}
	for rows.Next() {
		var peer string
		var a domain.AgentInfo
		if err := rows.Scan(&peer, &a.ID, &a.Name, &a.Description); err != nil {
			return nil, mapErr(err)
		}
		out[peer] = append(out[peer], a)
	}
	return out, mapErr(rows.Err())
}
