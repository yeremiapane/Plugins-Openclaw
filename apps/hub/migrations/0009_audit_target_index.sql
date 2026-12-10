-- 0009_audit_target_index.sql -- per-peer log view filters audit events by
-- actor or target peer; keep both lookups index-backed.

BEGIN;

CREATE INDEX IF NOT EXISTS idx_audit_target_time ON audit_events (target_id, happened_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor_time ON audit_events (actor_id, happened_at DESC);

COMMIT;
