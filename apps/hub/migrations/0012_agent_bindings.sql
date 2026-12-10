-- Agent -> peer wiring drawn on the dashboard canvas. A binding says "this
-- owner-side agent may talk to this peer". Purging a peer removes its bindings.
CREATE TABLE agent_bindings (
    id         TEXT PRIMARY KEY,
    owner_id   TEXT NOT NULL REFERENCES owners(id),
    agent_id   TEXT NOT NULL,
    peer_id    TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (owner_id, agent_id, peer_id)
);
CREATE INDEX agent_bindings_owner_idx ON agent_bindings (owner_id);
