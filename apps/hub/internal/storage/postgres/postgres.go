// Package postgres is the production pgx/v5 implementation of the domain
// storage contracts. WithTx uses a pgx transaction. DB-backed tests live in
// files tagged `//go:build integration` and are skipped by default because CI
// has no database.
package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// querier is satisfied by both *pgxpool.Pool and pgx.Tx, so repo methods work
// identically on the pool and inside a transaction.
type querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// Store is the pgx-backed domain.Store.
type Store struct {
	pool *pgxpool.Pool // nil when this Store is a transaction scope
	q    querier
}

// Compile-time assertion.
var _ domain.Store = (*Store)(nil)

// Open creates a connection pool from a DSN and returns a Store.
func Open(ctx context.Context, dsn string) (*Store, error) {
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, fmt.Errorf("pgxpool new: %w", err)
	}
	return &Store{pool: pool, q: pool}, nil
}

// NewWithPool wraps an existing pool (useful for tests).
func NewWithPool(pool *pgxpool.Pool) *Store {
	return &Store{pool: pool, q: pool}
}

// Pool exposes the underlying pool (nil inside a transaction scope).
func (s *Store) Pool() *pgxpool.Pool { return s.pool }

func (s *Store) Owners() domain.OwnerRepo               { return s }
func (s *Store) Invites() domain.InviteRepo             { return s }
func (s *Store) Peers() domain.PeerRepo                 { return s }
func (s *Store) Pairings() domain.PairingRepo           { return s }
func (s *Store) Conversations() domain.ConversationRepo { return s }
func (s *Store) Turns() domain.TurnRepo                 { return s }
func (s *Store) Messages() domain.MessageRepo           { return s }
func (s *Store) Deliveries() domain.DeliveryRepo        { return s }
func (s *Store) Audit() domain.AuditRepo                { return s }
func (s *Store) GuardNonces() domain.GuardNonceRepo     { return s }
func (s *Store) Attachments() domain.AttachmentRepo     { return s }

// Ping verifies backend connectivity.
func (s *Store) Ping(ctx context.Context) error {
	if s.pool == nil {
		return errors.New("postgres: ping on transaction scope")
	}
	return s.pool.Ping(ctx)
}

// Close releases the pool.
func (s *Store) Close() error {
	if s.pool != nil {
		s.pool.Close()
	}
	return nil
}

// WithTx runs fn inside a pgx transaction, committing on success and rolling
// back on error or panic.
func (s *Store) WithTx(ctx context.Context, fn func(ctx context.Context, tx domain.Store) error) error {
	if s.pool == nil {
		return errors.New("postgres: nested WithTx is not supported")
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	// A panic inside fn must still roll back: otherwise the transaction (and its
	// pooled connection) is never released and leaks for the life of the pool.
	// Re-panic after rollback so a programming-error crash is not swallowed.
	defer func() {
		if p := recover(); p != nil {
			_ = tx.Rollback(ctx)
			panic(p)
		}
	}()
	txStore := &Store{pool: nil, q: tx}
	if err := fn(ctx, txStore); err != nil {
		_ = tx.Rollback(ctx)
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit tx: %w", err)
	}
	return nil
}

// runInTx executes fn inside a single pgx transaction so multi-statement
// mutations commit atomically (or roll back together on error/panic). If this
// Store is already a transaction scope (pool nil) fn reuses it rather than
// opening an unsupported nested transaction. It mirrors WithTx but hands fn the
// concrete *Store so it can call repo methods and return typed values.
func (s *Store) runInTx(ctx context.Context, fn func(tx *Store) error) error {
	if s.pool == nil {
		return fn(s)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	// See WithTx: without this, a panic inside fn leaks the pooled connection
	// (neither Commit nor Rollback is ever called).
	defer func() {
		if p := recover(); p != nil {
			_ = tx.Rollback(ctx)
			panic(p)
		}
	}()
	if err := fn(&Store{q: tx}); err != nil {
		_ = tx.Rollback(ctx)
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit tx: %w", err)
	}
	return nil
}

// mapErr normalises pgx errors to domain sentinels.
func mapErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.ErrNotFound
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" { // unique_violation
		return domain.ErrConflict
	}
	return err
}

func coalesceJSON(b json.RawMessage) []byte {
	if len(b) == 0 {
		return []byte("{}")
	}
	return b
}

// --- OwnerRepo ---

func (s *Store) CreateOwner(ctx context.Context, o domain.Owner) (domain.Owner, error) {
	if o.Status == "" {
		o.Status = domain.OwnerActive
	}
	_, err := s.q.Exec(ctx,
		`INSERT INTO owners (id, name, status, created_at) VALUES ($1,$2,$3,$4)`,
		o.ID, o.Name, o.Status, o.CreatedAt)
	if err != nil {
		return domain.Owner{}, mapErr(err)
	}
	return o, nil
}

func (s *Store) GetOwner(ctx context.Context, id string) (domain.Owner, error) {
	var o domain.Owner
	err := s.q.QueryRow(ctx,
		`SELECT id, name, status, created_at FROM owners WHERE id=$1`, id).
		Scan(&o.ID, &o.Name, &o.Status, &o.CreatedAt)
	if err != nil {
		return domain.Owner{}, mapErr(err)
	}
	return o, nil
}

const ownerKeyCols = `id, owner_id, public_key, key_fingerprint, active, created_at, retired_at`

func scanOwnerKey(row pgx.Row) (domain.OwnerKey, error) {
	var k domain.OwnerKey
	err := row.Scan(&k.ID, &k.OwnerID, &k.PublicKey, &k.KeyFingerprint,
		&k.Active, &k.CreatedAt, &k.RetiredAt)
	return k, err
}

// AddOwnerKey inserts an owner key. When the new key is active, any prior active
// key for the owner is retired first in the same transaction so the partial
// unique index (one active key per owner) is never violated.
func (s *Store) AddOwnerKey(ctx context.Context, k domain.OwnerKey) (domain.OwnerKey, error) {
	err := s.runInTx(ctx, func(tx *Store) error {
		if k.Active {
			if _, err := tx.q.Exec(ctx,
				`UPDATE owner_keys SET active=FALSE, retired_at=$2
				 WHERE owner_id=$1 AND active=TRUE`, k.OwnerID, k.CreatedAt); err != nil {
				return mapErr(err)
			}
		}
		_, err := tx.q.Exec(ctx,
			`INSERT INTO owner_keys (`+ownerKeyCols+`) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
			k.ID, k.OwnerID, k.PublicKey, k.KeyFingerprint, k.Active, k.CreatedAt, k.RetiredAt)
		return mapErr(err)
	})
	if err != nil {
		return domain.OwnerKey{}, err
	}
	return k, nil
}

// ActivateOwnerKey retires every other active key, then marks the stored
// fingerprint active. Both writes commit together, so a unique-fingerprint
// conflict on insert cannot leave the previous key in place.
func (s *Store) ActivateOwnerKey(ctx context.Context, ownerID, fingerprint string, at time.Time) (domain.OwnerKey, error) {
	var out domain.OwnerKey
	err := s.runInTx(ctx, func(tx *Store) error {
		if _, err := tx.q.Exec(ctx,
			`UPDATE owner_keys SET active=FALSE, retired_at=$3
			 WHERE owner_id=$1 AND active=TRUE AND key_fingerprint<>$2`,
			ownerID, fingerprint, at); err != nil {
			return mapErr(err)
		}
		k, err := scanOwnerKey(tx.q.QueryRow(ctx,
			`UPDATE owner_keys SET active=TRUE, retired_at=NULL
			 WHERE owner_id=$1 AND key_fingerprint=$2
			 RETURNING `+ownerKeyCols, ownerID, fingerprint))
		if err != nil {
			return mapErr(err)
		}
		out = k
		return nil
	})
	if err != nil {
		return domain.OwnerKey{}, err
	}
	return out, nil
}

func (s *Store) GetActiveOwnerKey(ctx context.Context, ownerID string) (domain.OwnerKey, error) {
	k, err := scanOwnerKey(s.q.QueryRow(ctx,
		`SELECT `+ownerKeyCols+` FROM owner_keys WHERE owner_id=$1 AND active=TRUE`, ownerID))
	if err != nil {
		return domain.OwnerKey{}, mapErr(err)
	}
	return k, nil
}

func (s *Store) ResolveOwnerKey(ctx context.Context, ownerID, fingerprint string) (domain.OwnerKey, error) {
	k, err := scanOwnerKey(s.q.QueryRow(ctx,
		`SELECT `+ownerKeyCols+` FROM owner_keys WHERE owner_id=$1 AND key_fingerprint=$2`,
		ownerID, fingerprint))
	if err != nil {
		return domain.OwnerKey{}, mapErr(err)
	}
	return k, nil
}

// --- InviteRepo ---

const inviteCols = `id, owner_id, label, scope, token_hash, nonce_hash, expires_at, redeemed_at, revoked_at, created_at`

func scanInvite(row pgx.Row) (domain.Invite, error) {
	var inv domain.Invite
	err := row.Scan(&inv.ID, &inv.OwnerID, &inv.Label, &inv.Scope, &inv.TokenHash,
		&inv.NonceHash, &inv.ExpiresAt, &inv.RedeemedAt, &inv.RevokedAt, &inv.CreatedAt)
	return inv, err
}

func (s *Store) MintInvite(ctx context.Context, inv domain.Invite) (domain.Invite, error) {
	_, err := s.q.Exec(ctx,
		`INSERT INTO invites (`+inviteCols+`) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
		inv.ID, inv.OwnerID, inv.Label, inv.Scope, inv.TokenHash, inv.NonceHash,
		inv.ExpiresAt, inv.RedeemedAt, inv.RevokedAt, inv.CreatedAt)
	if err != nil {
		return domain.Invite{}, mapErr(err)
	}
	return inv, nil
}

func (s *Store) GetInvite(ctx context.Context, id string) (domain.Invite, error) {
	inv, err := scanInvite(s.q.QueryRow(ctx, `SELECT `+inviteCols+` FROM invites WHERE id=$1`, id))
	if err != nil {
		return domain.Invite{}, mapErr(err)
	}
	return inv, nil
}

func (s *Store) RedeemInviteAtomic(ctx context.Context, tokenHash []byte, now time.Time) (domain.Invite, error) {
	// Single-use choke point: only the first caller satisfies the predicate.
	inv, err := scanInvite(s.q.QueryRow(ctx,
		`UPDATE invites SET redeemed_at=$2
		 WHERE token_hash=$1 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > $2
		 RETURNING `+inviteCols, tokenHash, now))
	if err == nil {
		return inv, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return domain.Invite{}, mapErr(err)
	}
	// Classify the failure for a precise error.
	existing, lookupErr := scanInvite(s.q.QueryRow(ctx,
		`SELECT `+inviteCols+` FROM invites WHERE token_hash=$1`, tokenHash))
	if lookupErr != nil {
		return domain.Invite{}, mapErr(lookupErr)
	}
	switch existing.State(now) {
	case domain.InviteRevoked:
		return domain.Invite{}, fmt.Errorf("invite %s: %w", existing.ID, domain.ErrRevoked)
	case domain.InviteRedeemed:
		return domain.Invite{}, fmt.Errorf("invite %s: %w", existing.ID, domain.ErrConflict)
	case domain.InviteExpired:
		return domain.Invite{}, fmt.Errorf("invite %s: %w", existing.ID, domain.ErrExpired)
	default:
		return domain.Invite{}, fmt.Errorf("invite %s: %w", existing.ID, domain.ErrInvalidState)
	}
}

func (s *Store) RevokeInvite(ctx context.Context, id string, now time.Time) error {
	tag, err := s.q.Exec(ctx,
		`UPDATE invites SET revoked_at=$2 WHERE id=$1 AND redeemed_at IS NULL`, id, now)
	if err != nil {
		return mapErr(err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("invite %s: %w", id, domain.ErrInvalidState)
	}
	return nil
}

// --- PeerRepo ---

const peerCols = `id, owner_id, label, public_key, status, description, display_name, tags, revoked_at, last_seen_at, created_at`

// peerSelectCols adds autostart_off (not part of INSERT: it defaults to FALSE = autostart on).
const peerSelectCols = peerCols + `, autostart_off, service_state`

func scanPeer(row pgx.Row) (domain.Peer, error) {
	var p domain.Peer
	err := row.Scan(&p.ID, &p.OwnerID, &p.Label, &p.PublicKey, &p.Status, &p.Description,
		&p.DisplayName, &p.Tags, &p.RevokedAt, &p.LastSeenAt, &p.CreatedAt, &p.AutostartOff, &p.ServiceState)
	return p, err
}

func (s *Store) CreatePeer(ctx context.Context, p domain.Peer) (domain.Peer, error) {
	_, err := s.q.Exec(ctx,
		`INSERT INTO peers (`+peerCols+`) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
		p.ID, p.OwnerID, p.Label, p.PublicKey, p.Status, p.Description, p.DisplayName, p.Tags, p.RevokedAt, p.LastSeenAt, p.CreatedAt)
	if err != nil {
		return domain.Peer{}, mapErr(err)
	}
	return p, nil
}

func (s *Store) GetPeer(ctx context.Context, id string) (domain.Peer, error) {
	p, err := scanPeer(s.q.QueryRow(ctx, `SELECT `+peerSelectCols+` FROM peers WHERE id=$1`, id))
	if err != nil {
		return domain.Peer{}, mapErr(err)
	}
	return p, nil
}

func (s *Store) ListPeersByOwner(ctx context.Context, ownerID string, statuses ...domain.PeerStatus) ([]domain.Peer, error) {
	var (
		rows pgx.Rows
		err  error
	)
	if len(statuses) == 0 {
		rows, err = s.q.Query(ctx,
			`SELECT `+peerSelectCols+` FROM peers WHERE owner_id=$1 ORDER BY created_at`, ownerID)
	} else {
		ss := make([]string, len(statuses))
		for i, st := range statuses {
			ss[i] = string(st)
		}
		rows, err = s.q.Query(ctx,
			`SELECT `+peerSelectCols+` FROM peers WHERE owner_id=$1 AND status = ANY($2) ORDER BY created_at`,
			ownerID, ss)
	}
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()

	var out []domain.Peer
	for rows.Next() {
		p, scanErr := scanPeer(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) UpdatePeerStatus(ctx context.Context, id string, status domain.PeerStatus) error {
	tag, err := s.q.Exec(ctx, `UPDATE peers SET status=$2 WHERE id=$1 AND status <> 'revoked'`, id, status)
	if err != nil {
		return mapErr(err)
	}
	if tag.RowsAffected() == 1 {
		return nil
	}
	if _, err := s.GetPeer(ctx, id); err != nil {
		return err
	}
	return fmt.Errorf("peer %s: %w", id, domain.ErrInvalidState)
}

func (s *Store) SetLastSeen(ctx context.Context, id string, at time.Time) error {
	return s.execAffect(ctx, id, `UPDATE peers SET last_seen_at=$2 WHERE id=$1`, id, at)
}

func (s *Store) RevokePeer(ctx context.Context, id string, at time.Time) error {
	return s.runInTx(ctx, func(tx *Store) error {
		if err := tx.execAffect(ctx, id,
			`UPDATE peers SET status='revoked', revoked_at=$2, public_key=$3 WHERE id=$1`,
			id, at, make([]byte, 32)); err != nil {
			return err
		}
		if _, err := tx.q.Exec(ctx,
			`UPDATE conversations SET status='closed'
			 WHERE peer_id=$1 AND status IN ('active', 'waiting_clarification')`, id); err != nil {
			return mapErr(err)
		}
		if _, err := tx.q.Exec(ctx,
			`UPDATE turns SET status='expired'
			 WHERE status IN ('pending', 'active', 'waiting_clarification')
			   AND conversation_id IN (SELECT id FROM conversations WHERE peer_id=$1)`, id); err != nil {
			return mapErr(err)
		}
		if _, err := tx.q.Exec(ctx,
			`UPDATE deliveries SET state='dead_letter', last_error='peer_revoked'
			 WHERE target_peer_id=$1 AND state IN ('pending', 'in_flight')`, id); err != nil {
			return mapErr(err)
		}
		if _, err := tx.q.Exec(ctx,
			`UPDATE pairings SET state='revoked', revoked_at=$2
			 WHERE proposed_peer_id=$1 AND state IN ('invited','join_requested','pending_b_approval','pending_a_approval','mutually_verified')`,
			id, at); err != nil {
			return mapErr(err)
		}
		if _, err := tx.q.Exec(ctx,
			`UPDATE skill_commands SET status='expired', content='', updated_at=$2
			 WHERE peer_id=$1 AND status IN ('pending','claimed')`, id, at); err != nil {
			return mapErr(err)
		}
		return nil
	})
}

// PurgeRevokedPeer removes a revoked peer and the rows that point at it.
func (s *Store) PurgeRevokedPeer(ctx context.Context, id string) error {
	return s.WithTx(ctx, func(ctx context.Context, tx domain.Store) error {
		ps, ok := tx.(*Store)
		if !ok {
			return errors.New("postgres: purge requires a postgres transaction")
		}
		return ps.deleteRevokedPeer(ctx, id)
	})
}

func (s *Store) deleteRevokedPeer(ctx context.Context, id string) error {
	var status string
	err := s.q.QueryRow(ctx, `SELECT status FROM peers WHERE id=$1`, id).Scan(&status)
	if err != nil {
		return mapErr(err)
	}
	if status != string(domain.PeerRevoked) {
		return fmt.Errorf("peer %s: %w", id, domain.ErrInvalidState)
	}
	steps := []string{
		`DELETE FROM skill_commands WHERE peer_id=$1`,
		`DELETE FROM health_issues WHERE peer_id=$1`,
		`DELETE FROM deliveries WHERE target_peer_id=$1 OR message_id IN (
			SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.peer_id=$1)`,
		`DELETE FROM attachments WHERE peer_id=$1 OR conversation_id IN (SELECT id FROM conversations WHERE peer_id=$1)`,
		`UPDATE messages SET parent_message_id=NULL WHERE conversation_id IN (SELECT id FROM conversations WHERE peer_id=$1)`,
		`DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE peer_id=$1)`,
		`DELETE FROM turns WHERE conversation_id IN (SELECT id FROM conversations WHERE peer_id=$1)`,
		`DELETE FROM conversations WHERE peer_id=$1`,
		`DELETE FROM pairing_approvals WHERE peer_id=$1`,
		`DELETE FROM pairings WHERE proposed_peer_id=$1`,
		`DELETE FROM peers WHERE id=$1 AND status='revoked'`,
	}
	for _, stmt := range steps {
		if _, err := s.q.Exec(ctx, stmt, id); err != nil {
			return mapErr(err)
		}
	}
	return nil
}

func (s *Store) UpdatePeerDescription(ctx context.Context, id string, description *string) error {
	return s.execAffect(ctx, id, `UPDATE peers SET description=$2 WHERE id=$1`, id, description)
}

func (s *Store) UpdatePeerDisplayName(ctx context.Context, id string, name *string) error {
	return s.execAffect(ctx, id, `UPDATE peers SET display_name=$2 WHERE id=$1`, id, name)
}

func (s *Store) SetPeerServiceState(ctx context.Context, id string, state string) error {
	return s.execAffect(ctx, id, `UPDATE peers SET service_state=$2 WHERE id=$1`, id, state)
}

func (s *Store) SetPeerAutostart(ctx context.Context, id string, on bool) error {
	return s.execAffect(ctx, id, `UPDATE peers SET autostart_off=$2 WHERE id=$1`, id, !on)
}

func (s *Store) UpdatePeerTags(ctx context.Context, id string, tags []string) error {
	if len(tags) == 0 {
		tags = nil // stored as NULL
	}
	return s.execAffect(ctx, id, `UPDATE peers SET tags=$2 WHERE id=$1`, id, tags)
}

// --- PairingRepo ---

const pairingCols = `id, invite_id, owner_id, proposed_peer_id, state, owner_a_key_fingerprint,
	peer_b_key_fingerprint, verification_nonce_hash, b_approved_at, a_approved_at,
	expires_at, activated_at, rejected_at, revoked_at, created_at`

func scanPairing(row pgx.Row) (domain.Pairing, error) {
	var p domain.Pairing
	err := row.Scan(&p.ID, &p.InviteID, &p.OwnerID, &p.ProposedPeerID, &p.State,
		&p.OwnerAKeyFingerprint, &p.PeerBKeyFingerprint, &p.VerificationNonceHash,
		&p.BApprovedAt, &p.AApprovedAt, &p.ExpiresAt, &p.ActivatedAt,
		&p.RejectedAt, &p.RevokedAt, &p.CreatedAt)
	return p, err
}

func (s *Store) CreatePairing(ctx context.Context, p domain.Pairing) (domain.Pairing, error) {
	_, err := s.q.Exec(ctx,
		`INSERT INTO pairings (`+pairingCols+`)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
		p.ID, p.InviteID, p.OwnerID, p.ProposedPeerID, p.State, p.OwnerAKeyFingerprint,
		p.PeerBKeyFingerprint, p.VerificationNonceHash, p.BApprovedAt, p.AApprovedAt,
		p.ExpiresAt, p.ActivatedAt, p.RejectedAt, p.RevokedAt, p.CreatedAt)
	if err != nil {
		return domain.Pairing{}, mapErr(err)
	}
	return p, nil
}

func (s *Store) GetPairing(ctx context.Context, id string) (domain.Pairing, error) {
	p, err := scanPairing(s.q.QueryRow(ctx, `SELECT `+pairingCols+` FROM pairings WHERE id=$1`, id))
	if err != nil {
		return domain.Pairing{}, mapErr(err)
	}
	return p, nil
}

// terminalPairingStates is the in-query filter below (states that have ended
// the pairing flow), derived from domain.PairingState.Terminal so it can never
// drift out of sync with the domain's definition of "terminal".
var terminalPairingStates = terminalPairingStateStrings()

func terminalPairingStateStrings() []string {
	out := make([]string, 0, len(domain.PairingStates()))
	for _, st := range domain.PairingStates() {
		if st.Terminal() {
			out = append(out, string(st))
		}
	}
	return out
}

// ListPairingsByOwner filters in-query (parameterized, no interpolation). The
// terminal states are excluded with `state <> ALL($2)` when nonTerminalOnly is
// set. O(rows returned) with an index on owner_id; the result set is small.
func (s *Store) ListPairingsByOwner(ctx context.Context, ownerID string, nonTerminalOnly bool) ([]domain.Pairing, error) {
	query := `SELECT ` + pairingCols + ` FROM pairings WHERE owner_id=$1`
	args := []any{ownerID}
	if nonTerminalOnly {
		query += ` AND state <> ALL($2)`
		args = append(args, terminalPairingStates)
	}
	query += ` ORDER BY created_at`

	rows, err := s.q.Query(ctx, query, args...)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()

	var out []domain.Pairing
	for rows.Next() {
		p, scanErr := scanPairing(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) RecordApproval(ctx context.Context, a domain.PairingApproval) error {
	if !a.ActorSide.Valid() {
		return fmt.Errorf("actor side %q: %w", a.ActorSide, domain.ErrValidation)
	}
	// Stamp the matching side timestamp and advance state.
	var col, newState string
	if a.ActorSide == domain.ActorOwnerA {
		col = "a_approved_at"
		newState = string(domain.PairingMutuallyVerified)
	} else {
		col = "b_approved_at"
		newState = string(domain.PairingPendingAApproval)
	}
	// Insert + state advance must commit together: a crash between them would
	// otherwise leave an approval row without the corresponding state move (or
	// vice versa), desyncing the pairing.
	return s.runInTx(ctx, func(tx *Store) error {
		if _, err := tx.q.Exec(ctx,
			`INSERT INTO pairing_approvals
			 (id, pairing_id, invite_id, peer_id, actor_side, public_key_fingerprint, signed_challenge, approved_at)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
			a.ID, a.PairingID, a.InviteID, a.PeerID, a.ActorSide,
			a.PublicKeyFingerprint, a.SignedChallenge, a.ApprovedAt); err != nil {
			return mapErr(err)
		}
		if _, err := tx.q.Exec(ctx,
			`UPDATE pairings SET `+col+`=$2,
			   state = CASE WHEN state IN ('invited','join_requested','pending_b_approval','pending_a_approval')
			                THEN $3 ELSE state END
			 WHERE id=$1`,
			a.PairingID, a.ApprovedAt, newState); err != nil {
			return mapErr(err)
		}
		return nil
	})
}

func (s *Store) ActivateIfBothApproved(ctx context.Context, pairingID string, now time.Time) (domain.Peer, error) {
	var peer domain.Peer
	err := s.runInTx(ctx, func(tx *Store) error {
		p, err := tx.GetPairing(ctx, pairingID)
		if err != nil {
			return err
		}
		switch p.State {
		case domain.PairingRejected, domain.PairingRevoked, domain.PairingExpired:
			return fmt.Errorf("pairing %s state %s: %w", pairingID, p.State, domain.ErrInvalidState)
		case domain.PairingActive:
			return fmt.Errorf("pairing %s already active: %w", pairingID, domain.ErrConflict)
		}
		if !p.ExpiresAt.IsZero() && now.After(p.ExpiresAt) {
			return fmt.Errorf("pairing %s: %w", pairingID, domain.ErrExpired)
		}

		var hasA, hasB bool
		if err := tx.q.QueryRow(ctx,
			`SELECT bool_or(actor_side='OWNER_A'), bool_or(actor_side='OWNER_B')
			 FROM pairing_approvals WHERE pairing_id=$1`, pairingID).Scan(&hasA, &hasB); err != nil {
			return mapErr(err)
		}
		if !hasA || !hasB || p.AApprovedAt == nil || p.BApprovedAt == nil {
			return fmt.Errorf("pairing %s: %w", pairingID, domain.ErrNotApproved)
		}

		// The WHERE clause is the real guard: only a pre-active pairing may
		// transition, so a reject/revoke/expire (or a second activation)
		// committed between the read above and this UPDATE is never overwritten
		// (TOCTOU fail-closed). The peer UPDATE commits in the same transaction.
		tag, err := tx.q.Exec(ctx,
			`UPDATE pairings SET state='active', activated_at=$2
			 WHERE id=$1 AND state IN ('join_requested','pending_a_approval','pending_b_approval','mutually_verified')`,
			pairingID, now)
		if err != nil {
			return mapErr(err)
		}
		if tag.RowsAffected() == 0 {
			// A concurrent writer won the race to a terminal/active state.
			cur, rerr := tx.GetPairing(ctx, pairingID)
			if rerr != nil {
				return rerr
			}
			if cur.State == domain.PairingActive {
				return fmt.Errorf("pairing %s already active: %w", pairingID, domain.ErrConflict)
			}
			return fmt.Errorf("pairing %s state %s: %w", pairingID, cur.State, domain.ErrInvalidState)
		}
		// Guarded like the pairing UPDATE above: only a peer still in a
		// pre-activation status may flip to active, so a concurrent revoke that
		// committed first (e.g. an owner revoking while this activation is
		// in flight) is never resurrected back to active.
		peerTag, err := tx.q.Exec(ctx,
			`UPDATE peers SET status='active'
			 WHERE id=$1 AND status IN ('pending_b','pending_a','mutually_verified')`,
			p.ProposedPeerID)
		if err != nil {
			return mapErr(err)
		}
		if peerTag.RowsAffected() == 0 {
			cur, rerr := tx.GetPeer(ctx, p.ProposedPeerID)
			if rerr != nil {
				return rerr
			}
			return fmt.Errorf("peer %s status %s: %w", p.ProposedPeerID, cur.Status, domain.ErrInvalidState)
		}
		peer, err = tx.GetPeer(ctx, p.ProposedPeerID)
		return err
	})
	if err != nil {
		return domain.Peer{}, err
	}
	return peer, nil
}

func (s *Store) RejectPairing(ctx context.Context, id string, at time.Time) error {
	return s.execAffect(ctx, id,
		`UPDATE pairings SET state='rejected', rejected_at=$2 WHERE id=$1`, id, at)
}

func (s *Store) RevokePairing(ctx context.Context, id string, at time.Time) error {
	return s.execAffect(ctx, id,
		`UPDATE pairings SET state='revoked', revoked_at=$2 WHERE id=$1`, id, at)
}

// --- ConversationRepo ---

const convCols = `id, owner_id, peer_id, topic_key, remote_context_id, status, expires_at, last_activity_at, created_at`

func scanConversation(row pgx.Row) (domain.Conversation, error) {
	var c domain.Conversation
	err := row.Scan(&c.ID, &c.OwnerID, &c.PeerID, &c.TopicKey, &c.RemoteContextID,
		&c.Status, &c.ExpiresAt, &c.LastActivityAt, &c.CreatedAt)
	return c, err
}

func (s *Store) CreateConversation(ctx context.Context, c domain.Conversation) (domain.Conversation, error) {
	_, err := s.q.Exec(ctx,
		`INSERT INTO conversations (`+convCols+`) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
		c.ID, c.OwnerID, c.PeerID, c.TopicKey, c.RemoteContextID, c.Status,
		c.ExpiresAt, c.LastActivityAt, c.CreatedAt)
	if err != nil {
		return domain.Conversation{}, mapErr(err)
	}
	return c, nil
}

func (s *Store) GetConversation(ctx context.Context, id string) (domain.Conversation, error) {
	c, err := scanConversation(s.q.QueryRow(ctx, `SELECT `+convCols+` FROM conversations WHERE id=$1`, id))
	if err != nil {
		return domain.Conversation{}, mapErr(err)
	}
	return c, nil
}

func (s *Store) GetByContext(ctx context.Context, peerID, remoteContextID string) (domain.Conversation, error) {
	c, err := scanConversation(s.q.QueryRow(ctx,
		`SELECT `+convCols+` FROM conversations WHERE peer_id=$1 AND remote_context_id=$2`,
		peerID, remoteContextID))
	if err != nil {
		return domain.Conversation{}, mapErr(err)
	}
	return c, nil
}

func (s *Store) UpdateStatus(ctx context.Context, id string, status domain.ConversationStatus) error {
	return s.execAffect(ctx, id, `UPDATE conversations SET status=$2 WHERE id=$1`, id, status)
}

func (s *Store) TouchActivity(ctx context.Context, id string, at, expiresAt time.Time) error {
	return s.execAffect(ctx, id,
		`UPDATE conversations SET last_activity_at=$2, expires_at=$3 WHERE id=$1`,
		id, at, expiresAt)
}

func (s *Store) UpdateStatusAndActivity(ctx context.Context, id string, expectedStatus, status domain.ConversationStatus, at, expiresAt time.Time) (bool, error) {
	tag, err := s.q.Exec(ctx,
		`UPDATE conversations SET status=$3, last_activity_at=$4, expires_at=$5
		 WHERE id=$1 AND status=$2`,
		id, expectedStatus, status, at, expiresAt)
	if err != nil {
		return false, mapErr(err)
	}
	return tag.RowsAffected() == 1, nil
}

func (s *Store) ExpireIfIdle(ctx context.Context, id string, expectedStatus domain.ConversationStatus, cutoff time.Time) (bool, error) {
	tag, err := s.q.Exec(ctx,
		`UPDATE conversations SET status='expired'
		 WHERE id=$1 AND status=$2 AND last_activity_at <= $3`,
		id, expectedStatus, cutoff)
	if err != nil {
		return false, mapErr(err)
	}
	return tag.RowsAffected() == 1, nil
}

func (s *Store) DeferExpiry(ctx context.Context, id string, expectedStatus domain.ConversationStatus, expiresAt time.Time) error {
	_, err := s.q.Exec(ctx,
		`UPDATE conversations SET expires_at=$3
		 WHERE id=$1 AND status=$2 AND expires_at < $3`,
		id, expectedStatus, expiresAt)
	return mapErr(err)
}

func (s *Store) ListExpired(ctx context.Context, now time.Time, limit int) ([]domain.Conversation, error) {
	if limit <= 0 {
		limit = 100
	}
	rows, err := s.q.Query(ctx,
		`SELECT `+convCols+` FROM conversations
		 WHERE status IN ('active','waiting_clarification') AND expires_at <= $1
		 ORDER BY expires_at LIMIT $2`, now, limit)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var out []domain.Conversation
	for rows.Next() {
		c, scanErr := scanConversation(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// --- TurnRepo ---

func (s *Store) CreateTurn(ctx context.Context, t domain.Turn) (domain.Turn, error) {
	_, err := s.q.Exec(ctx,
		`INSERT INTO turns (id, conversation_id, initiated_by_owner, status, created_at)
		 VALUES ($1,$2,$3,$4,$5)`,
		t.ID, t.ConversationID, t.InitiatedByOwner, t.Status, t.CreatedAt)
	if err != nil {
		return domain.Turn{}, mapErr(err)
	}
	return t, nil
}

func (s *Store) GetTurn(ctx context.Context, id string) (domain.Turn, error) {
	var t domain.Turn
	err := s.q.QueryRow(ctx,
		`SELECT id, conversation_id, initiated_by_owner, status, created_at FROM turns WHERE id=$1`, id).
		Scan(&t.ID, &t.ConversationID, &t.InitiatedByOwner, &t.Status, &t.CreatedAt)
	if err != nil {
		return domain.Turn{}, mapErr(err)
	}
	return t, nil
}

func (s *Store) UpdateTurnStatus(ctx context.Context, id string, status domain.TurnStatus) error {
	return s.execAffect(ctx, id, `UPDATE turns SET status=$2 WHERE id=$1`, id, status)
}

func (s *Store) UpdateActiveTurnStatusByConversation(ctx context.Context, conversationID string, status domain.TurnStatus) error {
	_, err := s.q.Exec(ctx,
		`UPDATE turns SET status=$2 WHERE conversation_id=$1 AND status=$3`,
		conversationID, status, domain.TurnActive)
	if err != nil {
		return mapErr(err)
	}
	return nil
}

func (s *Store) ListStaleActive(ctx context.Context, cutoff time.Time, limit int) ([]domain.Turn, error) {
	if limit <= 0 {
		limit = 100
	}
	rows, err := s.q.Query(ctx,
		`SELECT id, conversation_id, initiated_by_owner, status, created_at FROM turns
		 WHERE status=$1 AND created_at <= $2
		 ORDER BY created_at LIMIT $3`, domain.TurnActive, cutoff, limit)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var out []domain.Turn
	for rows.Next() {
		var t domain.Turn
		if scanErr := rows.Scan(&t.ID, &t.ConversationID, &t.InitiatedByOwner, &t.Status, &t.CreatedAt); scanErr != nil {
			return nil, scanErr
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// --- MessageRepo ---

const messageCols = `id, conversation_id, turn_id, parent_message_id, kind, body_json, idempotency_key, created_at`

func scanMessage(row pgx.Row) (domain.Message, error) {
	var m domain.Message
	err := row.Scan(&m.ID, &m.ConversationID, &m.TurnID, &m.ParentMessageID,
		&m.Kind, &m.BodyJSON, &m.IdempotencyKey, &m.CreatedAt)
	return m, err
}

func (s *Store) InsertMessageIdempotent(ctx context.Context, m domain.Message) (domain.Message, bool, error) {
	tag, err := s.q.Exec(ctx,
		`INSERT INTO messages (`+messageCols+`) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
		 ON CONFLICT (conversation_id, idempotency_key) DO NOTHING`,
		m.ID, m.ConversationID, m.TurnID, m.ParentMessageID, m.Kind,
		coalesceJSON(m.BodyJSON), m.IdempotencyKey, m.CreatedAt)
	if err != nil {
		return domain.Message{}, false, mapErr(err)
	}
	if tag.RowsAffected() == 1 {
		return m, true, nil
	}
	// Conflict: return the already-stored row.
	existing, getErr := scanMessage(s.q.QueryRow(ctx,
		`SELECT `+messageCols+` FROM messages WHERE conversation_id=$1 AND idempotency_key=$2`,
		m.ConversationID, m.IdempotencyKey))
	if getErr != nil {
		return domain.Message{}, false, mapErr(getErr)
	}
	return existing, false, nil
}

func (s *Store) GetMessage(ctx context.Context, id string) (domain.Message, error) {
	m, err := scanMessage(s.q.QueryRow(ctx, `SELECT `+messageCols+` FROM messages WHERE id=$1`, id))
	if err != nil {
		return domain.Message{}, mapErr(err)
	}
	return m, nil
}

func (s *Store) ListByConversation(ctx context.Context, conversationID string) ([]domain.Message, error) {
	rows, err := s.q.Query(ctx,
		`SELECT `+messageCols+` FROM messages WHERE conversation_id=$1 ORDER BY created_at, id`, conversationID)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()

	var out []domain.Message
	for rows.Next() {
		m, scanErr := scanMessage(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// --- DeliveryRepo ---

// Canonical exec-state strings and the ack-timeout reason. They mirror the
// delivery package's ExecState values and the deliveries.exec_state CHECK
// constraint in migrations/0003; kept as literals here to avoid coupling the
// storage layer to the delivery package.
const (
	deliveryExecReceived = "RECEIVED"
	reasonAckTimeout     = "ack_timeout"
)

const deliveryCols = `id, message_id, target_peer_id, state, attempt_count, next_attempt_at, ack_deadline_at, acked_at, exec_state, quarantined, last_error, created_at`

func scanDelivery(row pgx.Row) (domain.Delivery, error) {
	var d domain.Delivery
	err := row.Scan(&d.ID, &d.MessageID, &d.TargetPeerID, &d.State, &d.AttemptCount,
		&d.NextAttemptAt, &d.AckDeadlineAt, &d.AckedAt, &d.ExecState, &d.Quarantined,
		&d.LastError, &d.CreatedAt)
	return d, err
}

func (s *Store) Enqueue(ctx context.Context, d domain.Delivery) (domain.Delivery, error) {
	if d.State == "" {
		d.State = domain.DeliveryPending
	}
	if d.ExecState == "" {
		d.ExecState = deliveryExecReceived
	}
	_, err := s.q.Exec(ctx,
		`INSERT INTO deliveries (`+deliveryCols+`) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
		d.ID, d.MessageID, d.TargetPeerID, d.State, d.AttemptCount,
		d.NextAttemptAt, d.AckDeadlineAt, d.AckedAt, d.ExecState, d.Quarantined,
		d.LastError, d.CreatedAt)
	if err != nil {
		return domain.Delivery{}, mapErr(err)
	}
	return d, nil
}

func (s *Store) ClaimDue(ctx context.Context, now time.Time, limit int) ([]domain.Delivery, error) {
	if limit <= 0 {
		limit = 100
	}
	// Atomic claim: flip pending->in_flight for due, non-quarantined rows,
	// skipping any locked by concurrent workers, and return the claimed rows.
	// Quarantined rows are excluded in-query so an UNKNOWN-reconciled delivery is
	// never auto-dispatched even after a restart (durable block).
	rows, err := s.q.Query(ctx,
		`UPDATE deliveries SET state='in_flight'
		 WHERE id IN (
		   SELECT id FROM deliveries
		   WHERE state='pending' AND quarantined=FALSE
		     AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
		   ORDER BY next_attempt_at NULLS FIRST
		   LIMIT $2 FOR UPDATE SKIP LOCKED
		 )
		 RETURNING `+deliveryCols, now, limit)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var out []domain.Delivery
	for rows.Next() {
		d, scanErr := scanDelivery(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) StampAckDeadline(ctx context.Context, id string, ackDeadline time.Time) error {
	return s.execAffect(ctx, id,
		`UPDATE deliveries SET ack_deadline_at=$2 WHERE id=$1`, id, ackDeadline)
}

func (s *Store) MarkSent(ctx context.Context, id string, ackDeadline time.Time) error {
	return s.execAffect(ctx, id,
		`UPDATE deliveries SET ack_deadline_at=$2, exec_state='RUNNING' WHERE id=$1`,
		id, ackDeadline)
}

func (s *Store) ReclaimStuckInFlight(ctx context.Context, now time.Time, limit int) ([]domain.Delivery, error) {
	if limit <= 0 {
		limit = 100
	}
	// Atomic reclaim: flip in_flight->pending for rows whose ack deadline has
	// passed (index-backed predicate), make them due now with an incremented
	// attempt, and return them so the caller can dead-letter exhausted ones.
	rows, err := s.q.Query(ctx,
		`UPDATE deliveries SET state='pending', attempt_count=attempt_count+1,
		   next_attempt_at=$1, ack_deadline_at=NULL, last_error=$3
		 WHERE id IN (
		   SELECT id FROM deliveries
		   WHERE state='in_flight' AND quarantined=FALSE
		     AND ack_deadline_at IS NOT NULL AND ack_deadline_at <= $1
		   ORDER BY ack_deadline_at
		   LIMIT $2 FOR UPDATE SKIP LOCKED
		 )
		 RETURNING `+deliveryCols, now, limit, reasonAckTimeout)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var out []domain.Delivery
	for rows.Next() {
		d, scanErr := scanDelivery(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) Quarantine(ctx context.Context, id string, reason string) error {
	return s.execAffect(ctx, id,
		`UPDATE deliveries SET quarantined=TRUE, exec_state='UNKNOWN',
		   last_error=COALESCE(NULLIF($2,''), last_error) WHERE id=$1`, id, reason)
}

func (s *Store) Ack(ctx context.Context, id string, at time.Time) error {
	return s.execAffect(ctx, id,
		`UPDATE deliveries SET state='acked', acked_at=$2, exec_state='COMPLETED',
		   ack_deadline_at=NULL WHERE id=$1`, id, at)
}

func (s *Store) Retry(ctx context.Context, id string, nextAttemptAt time.Time, reason string) error {
	return s.execAffect(ctx, id,
		`UPDATE deliveries SET state='pending', attempt_count=attempt_count+1,
		   next_attempt_at=$2, last_error=$3 WHERE id=$1`, id, nextAttemptAt, reason)
}

func (s *Store) DeadLetter(ctx context.Context, id string, reason string) error {
	return s.execAffect(ctx, id,
		`UPDATE deliveries SET state='dead_letter', last_error=$2 WHERE id=$1`, id, reason)
}

func (s *Store) GetDelivery(ctx context.Context, id string) (domain.Delivery, error) {
	d, err := scanDelivery(s.q.QueryRow(ctx, `SELECT `+deliveryCols+` FROM deliveries WHERE id=$1`, id))
	if err != nil {
		return domain.Delivery{}, mapErr(err)
	}
	return d, nil
}

// --- AuditRepo ---

func (s *Store) Append(ctx context.Context, e domain.AuditEvent) error {
	_, err := s.q.Exec(ctx,
		`INSERT INTO audit_events (id, actor_id, action, target_id, decision, metadata_json, happened_at)
		 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
		e.ID, e.ActorID, e.Action, e.TargetID, e.Decision, coalesceJSON(e.Metadata), e.HappenedAt)
	return mapErr(err)
}

// ConsumeGuardNonce provides the durable compare-and-set used by the live owner
// guard. The primary key makes consumption atomic across Hub replicas. Expired
// rows are reclaimed opportunistically without weakening the exact-expiry edge:
// a proof is still considered fresh when now == expiresAt, so only rows strictly
// older than now are deleted.
func (s *Store) ConsumeGuardNonce(ctx context.Context, key string, now, expiresAt time.Time) (bool, error) {
	if _, err := s.q.Exec(ctx, `DELETE FROM guard_nonces WHERE expires_at < $1`, now); err != nil {
		return false, fmt.Errorf("consume guard nonce cleanup: %w", err)
	}
	tag, err := s.q.Exec(ctx, `
		INSERT INTO guard_nonces (nonce_key, expires_at)
		VALUES ($1, $2)
		ON CONFLICT (nonce_key) DO NOTHING`, key, expiresAt)
	if err != nil {
		return false, fmt.Errorf("consume guard nonce: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// --- AttachmentRepo ---

const attachmentCols = `id, owner_id, peer_id, conversation_id, message_id, direction, mime_type, name, size_bytes, sha256, blob_key, status, expires_at, created_at`

func scanAttachment(row pgx.Row) (domain.Attachment, error) {
	var a domain.Attachment
	err := row.Scan(&a.ID, &a.OwnerID, &a.PeerID, &a.ConversationID, &a.MessageID,
		&a.Direction, &a.MimeType, &a.Name, &a.SizeBytes, &a.SHA256, &a.BlobKey,
		&a.Status, &a.ExpiresAt, &a.CreatedAt)
	return a, err
}

func (s *Store) CreateAttachment(ctx context.Context, a domain.Attachment) (domain.Attachment, error) {
	_, err := s.q.Exec(ctx,
		`INSERT INTO attachments (`+attachmentCols+`) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
		a.ID, a.OwnerID, a.PeerID, a.ConversationID, a.MessageID, a.Direction,
		a.MimeType, a.Name, a.SizeBytes, a.SHA256, a.BlobKey, a.Status, a.ExpiresAt, a.CreatedAt)
	if err != nil {
		return domain.Attachment{}, mapErr(err)
	}
	return a, nil
}

func (s *Store) GetAttachment(ctx context.Context, id string) (domain.Attachment, error) {
	a, err := scanAttachment(s.q.QueryRow(ctx, `SELECT `+attachmentCols+` FROM attachments WHERE id=$1`, id))
	if err != nil {
		return domain.Attachment{}, mapErr(err)
	}
	return a, nil
}

func (s *Store) MarkStored(ctx context.Context, id string, sha256 []byte, sizeBytes int64, expiresAt time.Time) (domain.Attachment, error) {
	tag, err := s.q.Exec(ctx,
		`UPDATE attachments SET sha256=$2, size_bytes=$3, status='stored', expires_at=$4 WHERE id=$1`,
		id, sha256, sizeBytes, expiresAt)
	if err != nil {
		return domain.Attachment{}, mapErr(err)
	}
	if tag.RowsAffected() == 0 {
		return domain.Attachment{}, fmt.Errorf("attachment %s: %w", id, domain.ErrNotFound)
	}
	return s.GetAttachment(ctx, id)
}

func (s *Store) ListExpiredAttachments(ctx context.Context, now time.Time, limit int) ([]domain.Attachment, error) {
	if limit <= 0 {
		limit = 100
	}
	rows, err := s.q.Query(ctx,
		`SELECT `+attachmentCols+` FROM attachments
		 WHERE expires_at <= $1
		 ORDER BY expires_at LIMIT $2`, now, limit)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var out []domain.Attachment
	for rows.Next() {
		a, scanErr := scanAttachment(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) DeleteAttachment(ctx context.Context, id string) error {
	return s.execAffect(ctx, id, `DELETE FROM attachments WHERE id=$1`, id)
}

func (s *Store) ListPeerBlobKeys(ctx context.Context, peerID string) ([]string, error) {
	rows, err := s.q.Query(ctx, `SELECT blob_key FROM attachments
 WHERE blob_key <> '' AND (peer_id=$1 OR conversation_id IN (SELECT id FROM conversations WHERE peer_id=$1))`, peerID)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var keys []string
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return nil, mapErr(err)
		}
		keys = append(keys, key)
	}
	return keys, mapErr(rows.Err())
}

// execAffect runs an UPDATE and returns ErrNotFound when no row matched.
func (s *Store) execAffect(ctx context.Context, id, sql string, args ...any) error {
	tag, err := s.q.Exec(ctx, sql, args...)
	if err != nil {
		return mapErr(err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%s: %w", id, domain.ErrNotFound)
	}
	return nil
}
