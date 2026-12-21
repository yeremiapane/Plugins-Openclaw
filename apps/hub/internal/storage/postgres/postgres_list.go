package postgres

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// Read-only listing queries for the admin API. Only column and table names are
// concatenated, and they are package constants; every caller-supplied value is
// a bind parameter. Ordering is newest-first on (timestamp, id) and the cursor
// uses a row-value comparison so the keyset position is exact.

// whereBuilder accumulates AND-ed predicates with positional bind parameters.
type whereBuilder struct {
	clauses []string
	args    []any
}

func (w *whereBuilder) add(clause string, arg any) {
	w.args = append(w.args, arg)
	w.clauses = append(w.clauses, strings.ReplaceAll(clause, "?", fmt.Sprintf("$%d", len(w.args))))
}

// addCursor appends the keyset predicate for the next-older page.
func (w *whereBuilder) addCursor(tsCol, idCol string, c *domain.Cursor) {
	if c == nil {
		return
	}
	w.args = append(w.args, c.At, c.ID)
	n := len(w.args)
	w.clauses = append(w.clauses, fmt.Sprintf("(%s, %s) < ($%d, $%d)", tsCol, idCol, n-1, n))
}

func (w *whereBuilder) sql() string {
	if len(w.clauses) == 0 {
		return ""
	}
	return " WHERE " + strings.Join(w.clauses, " AND ")
}

// limitArg appends the page limit and returns its placeholder.
func (w *whereBuilder) limitArg(p domain.Page) string {
	w.args = append(w.args, p.EffectiveLimit())
	return fmt.Sprintf("$%d", len(w.args))
}

// qualify prefixes each column of a comma-separated list with an alias.
func qualify(alias, cols string) string {
	parts := strings.Split(cols, ",")
	for i, c := range parts {
		parts[i] = alias + "." + strings.TrimSpace(c)
	}
	return strings.Join(parts, ", ")
}

func collect[T any](rows pgx.Rows, scan func(pgx.Row) (T, error)) ([]T, error) {
	defer rows.Close()
	var out []T
	for rows.Next() {
		v, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func (s *Store) ListInvitesByOwner(ctx context.Context, ownerID string, page domain.Page) ([]domain.Invite, error) {
	var w whereBuilder
	w.add("owner_id = ?", ownerID)
	w.addCursor("created_at", "id", page.Before)
	lim := w.limitArg(page)
	rows, err := s.q.Query(ctx,
		`SELECT `+inviteCols+` FROM invites`+w.sql()+` ORDER BY created_at DESC, id DESC LIMIT `+lim, w.args...)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, scanInvite)
}

func (s *Store) ListConversationsByOwner(ctx context.Context, ownerID string, f domain.ConversationFilter) ([]domain.Conversation, error) {
	var w whereBuilder
	w.add("owner_id = ?", ownerID)
	if f.PeerID != "" {
		w.add("peer_id = ?", f.PeerID)
	}
	if f.Status != "" {
		w.add("status = ?", string(f.Status))
	}
	if f.Since != nil {
		w.add("created_at >= ?", *f.Since)
	}
	if f.Until != nil {
		w.add("created_at < ?", *f.Until)
	}
	if f.PeerID == "" {
		w.clauses = append(w.clauses, `NOT EXISTS (SELECT 1 FROM peers rp WHERE rp.id = conversations.peer_id AND rp.status = 'revoked')`)
	}
	w.addCursor("created_at", "id", f.Page.Before)
	lim := w.limitArg(f.Page)
	rows, err := s.q.Query(ctx,
		`SELECT `+convCols+` FROM conversations`+w.sql()+` ORDER BY created_at DESC, id DESC LIMIT `+lim, w.args...)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, scanConversation)
}

func (s *Store) CountConversationsByPeer(ctx context.Context, ownerID, peerID string) (domain.ConversationCounts, error) {
	rows, err := s.q.Query(ctx,
		`SELECT status, count(*), max(last_activity_at) FROM conversations
		 WHERE owner_id=$1 AND peer_id=$2 GROUP BY status`, ownerID, peerID)
	if err != nil {
		return domain.ConversationCounts{}, mapErr(err)
	}
	defer rows.Close()
	out := domain.ConversationCounts{ByStatus: map[domain.ConversationStatus]int{}}
	for rows.Next() {
		var (
			status domain.ConversationStatus
			n      int
			last   *time.Time
		)
		if err := rows.Scan(&status, &n, &last); err != nil {
			return domain.ConversationCounts{}, err
		}
		out.ByStatus[status] = n
		out.Total += n
		if last != nil && (out.LastActivityAt == nil || last.After(*out.LastActivityAt)) {
			t := *last
			out.LastActivityAt = &t
		}
	}
	return out, rows.Err()
}

func (s *Store) ListDeliveriesByOwner(ctx context.Context, ownerID string, f domain.DeliveryFilter) ([]domain.Delivery, error) {
	var w whereBuilder
	w.add("p.owner_id = ?", ownerID)
	if f.PeerID != "" {
		w.add("d.target_peer_id = ?", f.PeerID)
	}
	if f.State != "" {
		w.add("d.state = ?", string(f.State))
	}
	if f.QuarantinedOnly {
		w.clauses = append(w.clauses, "d.quarantined")
	}
	if f.Since != nil {
		w.add("d.created_at >= ?", *f.Since)
	}
	if f.Until != nil {
		w.add("d.created_at < ?", *f.Until)
	}
	if f.PeerID == "" {
		w.clauses = append(w.clauses, `p.status <> 'revoked'`)
	}
	w.addCursor("d.created_at", "d.id", f.Page.Before)
	lim := w.limitArg(f.Page)
	rows, err := s.q.Query(ctx,
		`SELECT `+qualify("d", deliveryCols)+` FROM deliveries d JOIN peers p ON p.id = d.target_peer_id`+
			w.sql()+` ORDER BY d.created_at DESC, d.id DESC LIMIT `+lim, w.args...)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, scanDelivery)
}

func (s *Store) List(ctx context.Context, f domain.AuditFilter) ([]domain.AuditEvent, error) {
	var w whereBuilder
	if f.PeerID != "" {
		w.add("(actor_id = ? OR target_id = ?)", f.PeerID)
	}
	if f.ActorID != "" {
		w.add("actor_id = ?", f.ActorID)
	}
	if f.Action != "" {
		w.add("action = ?", f.Action)
	}
	if f.Decision != "" {
		w.add("decision = ?", f.Decision)
	}
	if f.Target != "" {
		w.add("target_id = ?", f.Target)
	}
	if f.Since != nil {
		w.add("happened_at >= ?", *f.Since)
	}
	if f.Until != nil {
		w.add("happened_at < ?", *f.Until)
	}
	if f.PeerID == "" {
		w.clauses = append(w.clauses, `NOT EXISTS (SELECT 1 FROM peers rp WHERE rp.status = 'revoked' AND (rp.id = audit_events.actor_id OR rp.id = audit_events.target_id))`)
	}
	w.addCursor("happened_at", "id", f.Page.Before)
	lim := w.limitArg(f.Page)
	rows, err := s.q.Query(ctx,
		`SELECT id, actor_id, action, target_id, decision, metadata_json, happened_at FROM audit_events`+
			w.sql()+` ORDER BY happened_at DESC, id DESC LIMIT `+lim, w.args...)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, func(r pgx.Row) (domain.AuditEvent, error) {
		var e domain.AuditEvent
		err := r.Scan(&e.ID, &e.ActorID, &e.Action, &e.TargetID, &e.Decision, &e.Metadata, &e.HappenedAt)
		return e, err
	})
}
