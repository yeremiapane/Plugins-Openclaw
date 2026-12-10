-- Agent names reported by the plugins, so the dashboard can show them without
-- the user typing ids. Informational only: nothing here grants access (that is
-- agent_bindings). Each report replaces the previous list for its subject.
CREATE TABLE owner_agents (
    owner_id    TEXT NOT NULL REFERENCES owners(id),
    agent_id    TEXT NOT NULL,
    name        TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, agent_id)
);
CREATE TABLE peer_agents (
    peer_id     TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    agent_id    TEXT NOT NULL,
    name        TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (peer_id, agent_id)
);
