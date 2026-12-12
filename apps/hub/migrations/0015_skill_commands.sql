-- Remote skill management (phase 2): a queue of signed commands that a runtime
-- executor pulls and applies on its own machine. Content is bounded (16 KiB)
-- and rows are pruned after a day.
CREATE TABLE skill_commands (
    id         TEXT PRIMARY KEY,
    owner_id   TEXT NOT NULL,
    peer_id    TEXT NOT NULL DEFAULT '',
    agent_id   TEXT NOT NULL,
    runtime    TEXT NOT NULL,
    op         TEXT NOT NULL CHECK (op IN ('put','delete')),
    skill      TEXT NOT NULL,
    content    TEXT NOT NULL DEFAULT '',
    status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','done','failed','expired')),
    message    TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX skill_commands_target ON skill_commands (owner_id, peer_id, runtime, status);
