-- Durable, rotatable Ed25519 owner keys; at most one key is active per owner.

BEGIN;

CREATE TABLE owner_keys (
    id              TEXT PRIMARY KEY,
    owner_id        TEXT NOT NULL REFERENCES owners(id),
    public_key      BYTEA NOT NULL,
    key_fingerprint TEXT NOT NULL,
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    retired_at      TIMESTAMPTZ,
    UNIQUE (owner_id, key_fingerprint)
);

-- Resolve the active key for an owner in O(log n) and enforce one active key.
CREATE UNIQUE INDEX idx_owner_keys_one_active ON owner_keys (owner_id) WHERE active;

COMMIT;
