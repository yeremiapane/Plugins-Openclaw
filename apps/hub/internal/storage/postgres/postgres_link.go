package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/openclaw/superlink/hub/internal/domain"
)

const linkCols = `id, peer_a, peer_b, direction, policy, created_at, updated_at`

func scanLink(row interface{ Scan(...any) error }) (domain.PeerLink, error) {
	var l domain.PeerLink
	var dir string
	var policy []byte
	err := row.Scan(&l.ID, &l.PeerA, &l.PeerB, &dir, &policy, &l.CreatedAt, &l.UpdatedAt)
	if err != nil {
		return domain.PeerLink{}, err
	}
	l.Direction = domain.LinkDirection(dir)
	if len(policy) > 0 && string(policy) != "null" {
		if err := json.Unmarshal(policy, &l.Policy); err != nil {
			return domain.PeerLink{}, fmt.Errorf("decode link policy: %w", err)
		}
	}
	if l.Policy.AllowedMimeTypes == nil {
		l.Policy.AllowedMimeTypes = []string{}
	}
	return l, err
}

func (s *Store) PutLink(ctx context.Context, ownerID string, l domain.PeerLink) (domain.PeerLink, error) {
	row := s.q.QueryRow(ctx, `INSERT INTO peer_links (id, owner_id, peer_a, peer_b, direction, created_at, updated_at)
 VALUES ($1,$2,$3,$4,$5,$6,$6)
 ON CONFLICT (owner_id, peer_a, peer_b) DO UPDATE SET direction=EXCLUDED.direction, updated_at=EXCLUDED.updated_at
 RETURNING `+linkCols, l.ID, ownerID, l.PeerA, l.PeerB, string(l.Direction), l.UpdatedAt)
	out, err := scanLink(row)
	return out, mapErr(err)
}

func (s *Store) SetLinkPolicy(ctx context.Context, ownerID, id string, p domain.LinkPolicy) (domain.PeerLink, error) {
	raw, err := json.Marshal(p)
	if err != nil {
		return domain.PeerLink{}, err
	}
	out, err := scanLink(s.q.QueryRow(ctx, `UPDATE peer_links SET policy=$3::jsonb, updated_at=now() WHERE owner_id=$1 AND id=$2 RETURNING `+linkCols, ownerID, id, string(raw)))
	return out, mapErr(err)
}

func (s *Store) GetLinkBetween(ctx context.Context, ownerID, x, y string) (domain.PeerLink, error) {
	a, b := x, y
	if a > b {
		a, b = b, a
	}
	out, err := scanLink(s.q.QueryRow(ctx, `SELECT `+linkCols+` FROM peer_links WHERE owner_id=$1 AND peer_a=$2 AND peer_b=$3`, ownerID, a, b))
	return out, mapErr(err)
}

func (s *Store) queryLinks(ctx context.Context, q string, args ...any) ([]domain.PeerLink, error) {
	rows, err := s.q.Query(ctx, q, args...)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	out := []domain.PeerLink{}
	for rows.Next() {
		l, err := scanLink(rows)
		if err != nil {
			return nil, mapErr(err)
		}
		out = append(out, l)
	}
	return out, mapErr(rows.Err())
}

func (s *Store) ListLinks(ctx context.Context, ownerID string) ([]domain.PeerLink, error) {
	return s.queryLinks(ctx, `SELECT `+linkCols+` FROM peer_links WHERE owner_id=$1 ORDER BY created_at, id`, ownerID)
}

func (s *Store) ListLinksForPeer(ctx context.Context, ownerID, peerID string) ([]domain.PeerLink, error) {
	return s.queryLinks(ctx, `SELECT `+linkCols+` FROM peer_links WHERE owner_id=$1 AND (peer_a=$2 OR peer_b=$2) ORDER BY created_at, id`, ownerID, peerID)
}

func (s *Store) DeleteLink(ctx context.Context, ownerID, id string) (domain.PeerLink, bool, error) {
	l, err := scanLink(s.q.QueryRow(ctx, `DELETE FROM peer_links WHERE owner_id=$1 AND id=$2 RETURNING `+linkCols, ownerID, id))
	if err != nil {
		if errors.Is(mapErr(err), domain.ErrNotFound) {
			return domain.PeerLink{}, false, nil
		}
		return domain.PeerLink{}, false, mapErr(err)
	}
	return l, true, nil
}

func (s *Store) PutLinkConversation(ctx context.Context, ownerID string, lc domain.LinkConversation) error {
	_, err := s.q.Exec(ctx, `INSERT INTO link_conversations (conversation_id, owner_id, link_id, from_peer_id, to_peer_id, from_agent, to_agent, created_at)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (conversation_id) DO NOTHING`,
		lc.ConversationID, ownerID, lc.LinkID, lc.FromPeerID, lc.ToPeerID, lc.FromAgent, lc.ToAgent, lc.CreatedAt)
	return mapErr(err)
}

func (s *Store) GetLinkConversation(ctx context.Context, ownerID, conversationID string) (domain.LinkConversation, error) {
	var lc domain.LinkConversation
	err := s.q.QueryRow(ctx, `SELECT conversation_id, link_id, from_peer_id, to_peer_id, from_agent, to_agent, created_at
 FROM link_conversations WHERE owner_id=$1 AND conversation_id=$2`, ownerID, conversationID).
		Scan(&lc.ConversationID, &lc.LinkID, &lc.FromPeerID, &lc.ToPeerID, &lc.FromAgent, &lc.ToAgent, &lc.CreatedAt)
	return lc, mapErr(err)
}

func (s *Store) ListLinkConversations(ctx context.Context, ownerID, fromPeerID string, limit int) ([]domain.LinkConversation, error) {
	if limit <= 0 || limit > 200 {
		limit = 200
	}
	rows, err := s.q.Query(ctx, `SELECT conversation_id, link_id, from_peer_id, to_peer_id, from_agent, to_agent, created_at
 FROM link_conversations WHERE owner_id=$1 AND from_peer_id=$2 ORDER BY created_at DESC, conversation_id DESC LIMIT $3`, ownerID, fromPeerID, limit)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	out := []domain.LinkConversation{}
	for rows.Next() {
		var lc domain.LinkConversation
		if err := rows.Scan(&lc.ConversationID, &lc.LinkID, &lc.FromPeerID, &lc.ToPeerID, &lc.FromAgent, &lc.ToAgent, &lc.CreatedAt); err != nil {
			return nil, mapErr(err)
		}
		out = append(out, lc)
	}
	return out, mapErr(rows.Err())
}
