-- 0007_admin_read_indexes.sql -- keyset-pagination indexes for the read-only
-- admin listings (newest first on created_at/happened_at, id as tiebreaker).
-- Index-only change: no data is rewritten and no behaviour of existing paths
-- changes.

BEGIN;

CREATE INDEX IF NOT EXISTS idx_invites_owner_created
    ON invites (owner_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_owner_created
    ON conversations (owner_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_deliveries_created
    ON deliveries (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_happened
    ON audit_events (happened_at DESC, id DESC);

COMMIT;
