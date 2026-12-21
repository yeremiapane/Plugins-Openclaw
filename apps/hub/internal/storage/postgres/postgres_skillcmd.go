package postgres

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func (s *Store) CreateSkillCommand(ctx context.Context, c domain.SkillCommand) error {
	_, err := s.q.Exec(ctx,
		`INSERT INTO skill_commands (id, owner_id, peer_id, agent_id, runtime, op, skill, content, status, message, created_at, updated_at)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'',$10,$10)`,
		c.ID, c.OwnerID, c.PeerID, c.AgentID, c.Runtime, c.Op, c.Skill, c.Content, domain.SkillPending, c.CreatedAt)
	return mapErr(err)
}

func (s *Store) ExpireSkillCommands(ctx context.Context, now time.Time) (int, error) {
	tag, err := s.q.Exec(ctx,
		`UPDATE skill_commands SET status='expired', content='', updated_at=$2
		  WHERE status IN ('pending','claimed') AND created_at < $1`,
		now.Add(-domain.SkillCommandTTL), now)
	if err != nil {
		return 0, mapErr(err)
	}
	return int(tag.RowsAffected()), nil
}

func (s *Store) ClaimSkillCommands(ctx context.Context, owner, peer, runtime string, now time.Time) ([]domain.SkillCommand, error) {
	if _, err := s.q.Exec(ctx,
		`UPDATE skill_commands SET content='' WHERE op IN ('get','inspect','config-get','config-models','config-raw-get','secret-key','model-login','ext-get','ext-act') AND content <> '' AND updated_at < $1`,
		now.Add(-domain.SkillResultTTL)); err != nil {
		return nil, mapErr(err)
	}
	if _, err := s.q.Exec(ctx,
		`UPDATE skill_commands SET status='expired', content='', updated_at=$5
		  WHERE owner_id=$1 AND peer_id=$2 AND runtime=$3 AND status IN ('pending','claimed') AND created_at < $4`,
		owner, peer, runtime, now.Add(-domain.SkillCommandTTL), now); err != nil {
		return nil, mapErr(err)
	}
	// Redeliver a claim whose response was lost. A claim newer than the lease stays with its holder.
	stale, err := s.q.Query(ctx,
		`UPDATE skill_commands SET updated_at=$4
		  WHERE owner_id=$1 AND peer_id=$2 AND runtime=$3 AND status='claimed' AND updated_at < $5
		RETURNING id, peer_id, agent_id, runtime, op, skill, content, status, created_at, updated_at`,
		owner, peer, runtime, now, now.Add(-domain.SkillClaimLease))
	if err != nil {
		return nil, mapErr(err)
	}
	out, err := collectSkillCmds(stale)
	if err != nil {
		return nil, mapErr(err)
	}
	rows, err := s.q.Query(ctx,
		`UPDATE skill_commands SET status='claimed', updated_at=$4
		  WHERE owner_id=$1 AND peer_id=$2 AND runtime=$3 AND status='pending'
		RETURNING id, peer_id, agent_id, runtime, op, skill, content, status, created_at, updated_at`,
		owner, peer, runtime, now)
	if err != nil {
		return nil, mapErr(err)
	}
	fresh, err := collectSkillCmds(rows)
	if err != nil {
		return nil, mapErr(err)
	}
	return append(out, fresh...), nil
}

func collectSkillCmds(rows pgx.Rows) ([]domain.SkillCommand, error) {
	defer rows.Close()
	out := []domain.SkillCommand{}
	for rows.Next() {
		var c domain.SkillCommand
		if err := rows.Scan(&c.ID, &c.PeerID, &c.AgentID, &c.Runtime, &c.Op, &c.Skill, &c.Content, &c.Status, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) FinishSkillCommand(ctx context.Context, owner, peer, id string, ok bool, message, result string, now time.Time) (bool, error) {
	status := domain.SkillDone
	if !ok {
		status = domain.SkillFailed
	}
	tag, err := s.q.Exec(ctx,
		`UPDATE skill_commands SET status=$4, message=$5, updated_at=$6,
		        content = CASE WHEN op IN ('get','inspect','config-get','config-models','config-raw-get','secret-key','model-login','ext-get','ext-act') AND $4='done' THEN $7 ELSE '' END
		  WHERE id=$1 AND owner_id=$2 AND peer_id=$3 AND status='claimed'`,
		id, owner, peer, status, message, now, result)
	if err != nil {
		return false, mapErr(err)
	}
	return tag.RowsAffected() == 1, nil
}

func (s *Store) ListSkillCommands(ctx context.Context, owner string, limit int) ([]domain.SkillCommand, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.q.Query(ctx,
		`SELECT id, peer_id, agent_id, runtime, op, skill, status, message, created_at, updated_at,
		        CASE WHEN op IN ('get','inspect','config-get','config-models','config-raw-get','secret-key','model-login','ext-get','ext-act') AND updated_at > $3 THEN content ELSE '' END
		   FROM skill_commands WHERE owner_id=$1 ORDER BY created_at DESC LIMIT $2`, owner, limit, time.Now().UTC().Add(-domain.SkillResultTTL))
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	out := []domain.SkillCommand{}
	for rows.Next() {
		var c domain.SkillCommand
		if err := rows.Scan(&c.ID, &c.PeerID, &c.AgentID, &c.Runtime, &c.Op, &c.Skill, &c.Status, &c.Message, &c.CreatedAt, &c.UpdatedAt, &c.Content); err != nil {
			return nil, mapErr(err)
		}
		out = append(out, c)
	}
	return out, mapErr(rows.Err())
}
