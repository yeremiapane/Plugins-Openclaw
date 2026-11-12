-- Initial constrained schema. IDs are prefixed ULID text, timestamps use
-- TIMESTAMPTZ, and only binary hashes/key material—not raw invite tokens—persist.

BEGIN;

CREATE TABLE owners (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active', 'disabled')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE invites (
    id          TEXT PRIMARY KEY,
    owner_id    TEXT NOT NULL REFERENCES owners(id),
    label       TEXT NOT NULL DEFAULT '',
    scope       TEXT NOT NULL DEFAULT 'pair.readonly',
    token_hash  BYTEA NOT NULL UNIQUE,     -- SHA-256 of raw token; raw never stored
    nonce_hash  BYTEA,
    expires_at  TIMESTAMPTZ NOT NULL,
    redeemed_at TIMESTAMPTZ,               -- set exactly once via atomic UPDATE
    revoked_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_invites_owner ON invites (owner_id);

CREATE TABLE peers (
    id           TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL REFERENCES owners(id),
    label        TEXT NOT NULL,
    public_key   BYTEA NOT NULL,
    status       TEXT NOT NULL
                     CHECK (status IN ('pending_b', 'pending_a', 'mutually_verified',
                                       'active', 'offline', 'revoked', 'rejected')),
    revoked_at   TIMESTAMPTZ,
    last_seen_at TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_peers_owner_status ON peers (owner_id, status);

-- Unique invite ownership prevents pairing transfer.
CREATE TABLE pairings (
    id                      TEXT PRIMARY KEY,
    invite_id               TEXT NOT NULL UNIQUE REFERENCES invites(id),
    owner_id                TEXT NOT NULL REFERENCES owners(id),
    proposed_peer_id        TEXT NOT NULL REFERENCES peers(id),
    state                   TEXT NOT NULL
                                CHECK (state IN ('invited', 'join_requested',
                                                 'pending_b_approval', 'pending_a_approval',
                                                 'mutually_verified', 'active',
                                                 'rejected', 'expired', 'revoked')),
    owner_a_key_fingerprint TEXT NOT NULL DEFAULT '',
    peer_b_key_fingerprint  TEXT NOT NULL DEFAULT '',
    verification_nonce_hash BYTEA,
    b_approved_at           TIMESTAMPTZ,
    a_approved_at           TIMESTAMPTZ,
    expires_at              TIMESTAMPTZ NOT NULL,
    activated_at            TIMESTAMPTZ,
    rejected_at             TIMESTAMPTZ,
    revoked_at              TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_pairings_owner_state ON pairings (owner_id, state);
CREATE INDEX idx_pairings_peer ON pairings (proposed_peer_id);

-- Immutable consent is unique per pairing side.
CREATE TABLE pairing_approvals (
    id                     TEXT PRIMARY KEY,
    pairing_id             TEXT NOT NULL REFERENCES pairings(id),
    invite_id              TEXT NOT NULL REFERENCES invites(id),
    peer_id                TEXT NOT NULL REFERENCES peers(id),
    actor_side             TEXT NOT NULL CHECK (actor_side IN ('OWNER_A', 'OWNER_B')),
    public_key_fingerprint TEXT NOT NULL,
    signed_challenge       BYTEA NOT NULL,
    approved_at            TIMESTAMPTZ NOT NULL,
    UNIQUE (pairing_id, actor_side),
    UNIQUE (invite_id, actor_side)
);

CREATE TABLE conversations (
    id                TEXT PRIMARY KEY,
    owner_id          TEXT NOT NULL REFERENCES owners(id),
    peer_id           TEXT NOT NULL REFERENCES peers(id),
    topic_key         TEXT NOT NULL DEFAULT '',
    remote_context_id VARCHAR(128) NOT NULL,
    status            TEXT NOT NULL
                          CHECK (status IN ('active', 'waiting_clarification',
                                            'closed', 'expired')),
    expires_at        TIMESTAMPTZ NOT NULL,
    last_activity_at  TIMESTAMPTZ NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (peer_id, remote_context_id)
);
CREATE INDEX idx_conversations_owner_status ON conversations (owner_id, status);

CREATE TABLE turns (
    id                 TEXT PRIMARY KEY,
    conversation_id    TEXT NOT NULL REFERENCES conversations(id),
    initiated_by_owner BOOLEAN NOT NULL,
    status             TEXT NOT NULL
                           CHECK (status IN ('pending', 'active', 'waiting_clarification',
                                             'completed', 'expired', 'failed')),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_turns_conversation ON turns (conversation_id);

CREATE TABLE messages (
    id                TEXT PRIMARY KEY,
    conversation_id   TEXT NOT NULL REFERENCES conversations(id),
    turn_id           TEXT NOT NULL REFERENCES turns(id),
    parent_message_id TEXT REFERENCES messages(id),
    kind              TEXT NOT NULL,
    body_json         JSONB NOT NULL,
    idempotency_key   TEXT NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (conversation_id, idempotency_key)
);
CREATE INDEX idx_messages_conversation_created ON messages (conversation_id, created_at);

CREATE TABLE deliveries (
    id              TEXT PRIMARY KEY,
    message_id      TEXT NOT NULL REFERENCES messages(id),
    target_peer_id  TEXT NOT NULL REFERENCES peers(id),
    state           TEXT NOT NULL
                        CHECK (state IN ('pending', 'in_flight', 'acked',
                                         'failed', 'dead_letter')),
    attempt_count   INT NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ,
    acked_at        TIMESTAMPTZ,
    last_error      TEXT NOT NULL DEFAULT '',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Drives the "claim due deliveries" scan.
CREATE INDEX idx_deliveries_due ON deliveries (state, next_attempt_at);

CREATE TABLE audit_events (
    id            TEXT PRIMARY KEY,
    actor_id      TEXT NOT NULL,
    action        TEXT NOT NULL,
    target_id     TEXT,
    decision      TEXT NOT NULL,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    happened_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_action_time ON audit_events (action, happened_at);

COMMIT;
