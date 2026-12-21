package postgres

import (
	"context"
	"encoding/json"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func (s *Store) ReplaceOwnerAgents(ctx context.Context, owner, runtime string, agents []domain.AgentInfo) error {
	return s.replaceAgents(ctx, "owner_agents", "owner_id", owner, runtime, true, agents)
}

func (s *Store) ReplacePeerAgents(ctx context.Context, peer string, agents []domain.AgentInfo) error {
	return s.replaceAgents(ctx, "peer_agents", "peer_id", peer, "", false, agents)
}

func skillsJSON(a domain.AgentInfo) []byte {
	if len(a.Skills) == 0 {
		return []byte("[]")
	}
	b, err := json.Marshal(a.Skills)
	if err != nil {
		return []byte("[]")
	}
	return b
}

// replaceAgents swaps the list in one transaction when the store can, so a
// reader never sees a half-written list. scoped limits the delete to one
// runtime (owner side). table and col are constants.
func (s *Store) replaceAgents(ctx context.Context, table, col, subject, runtime string, scoped bool, agents []domain.AgentInfo) error {
	run := func(q querier) error {
		del := `DELETE FROM ` + table + ` WHERE ` + col + `=$1`
		args := []any{subject}
		if scoped {
			del += ` AND runtime=$2`
			args = append(args, runtime)
		}
		if _, err := q.Exec(ctx, del, args...); err != nil {
			return err
		}
		for _, a := range agents {
			if _, err := q.Exec(ctx,
				`INSERT INTO `+table+` (`+col+`, agent_id, name, description, runtime, skills, model) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
				subject, a.ID, a.Name, a.Description, a.Runtime, string(skillsJSON(a)), a.Model); err != nil {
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

func scanAgent(row interface{ Scan(...any) error }, peer *string) (domain.AgentInfo, error) {
	var a domain.AgentInfo
	var raw []byte
	var err error
	if peer != nil {
		err = row.Scan(peer, &a.ID, &a.Name, &a.Description, &a.Runtime, &raw, &a.Model)
	} else {
		err = row.Scan(&a.ID, &a.Name, &a.Description, &a.Runtime, &raw, &a.Model)
	}
	if err != nil {
		return a, err
	}
	if len(raw) > 2 {
		_ = json.Unmarshal(raw, &a.Skills)
	}
	return a, nil
}

func (s *Store) ListOwnerAgents(ctx context.Context, owner string) ([]domain.AgentInfo, error) {
	rows, err := s.q.Query(ctx,
		`SELECT agent_id, name, description, runtime, skills, model FROM owner_agents WHERE owner_id=$1 ORDER BY agent_id`, owner)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	out := []domain.AgentInfo{}
	for rows.Next() {
		a, err := scanAgent(rows, nil)
		if err != nil {
			return nil, mapErr(err)
		}
		out = append(out, a)
	}
	return out, mapErr(rows.Err())
}

func (s *Store) ListPeerAgents(ctx context.Context, owner string) (map[string][]domain.AgentInfo, error) {
	rows, err := s.q.Query(ctx,
		`SELECT pa.peer_id, pa.agent_id, pa.name, pa.description, pa.runtime, pa.skills, pa.model
		   FROM peer_agents pa JOIN peers p ON p.id = pa.peer_id
		  WHERE p.owner_id=$1 ORDER BY pa.peer_id, pa.agent_id`, owner)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	out := map[string][]domain.AgentInfo{}
	for rows.Next() {
		var peer string
		a, err := scanAgent(rows, &peer)
		if err != nil {
			return nil, mapErr(err)
		}
		out[peer] = append(out[peer], a)
	}
	return out, mapErr(rows.Err())
}
