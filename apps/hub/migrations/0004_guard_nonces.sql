-- 0004_guard_nonces.sql -- durable, cluster-wide live-guard replay defense.

BEGIN;

CREATE TABLE guard_nonces (
    nonce_key  TEXT PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_guard_nonces_expires_at ON guard_nonces (expires_at);

COMMIT;
