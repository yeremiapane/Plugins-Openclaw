-- Failures a plugin sees on its own machine (a chat channel that dropped, a
-- model login that expired, a gateway that stopped). Each report is a full
-- snapshot of that machine: issues still present are refreshed, issues that
-- vanished are marked resolved. peer_id is '' for the owner's own machine.
-- Informational only: nothing here grants access.
CREATE TABLE health_issues (
    id          TEXT PRIMARY KEY,
    owner_id    TEXT NOT NULL REFERENCES owners(id),
    peer_id     TEXT NOT NULL DEFAULT '',
    key         TEXT NOT NULL,
    kind        TEXT NOT NULL,
    severity    TEXT NOT NULL,
    subject     TEXT NOT NULL,
    code        TEXT NOT NULL,
    message     TEXT NOT NULL,
    first_seen  TIMESTAMPTZ NOT NULL,
    last_seen   TIMESTAMPTZ NOT NULL,
    resolved_at TIMESTAMPTZ,
    acked_at    TIMESTAMPTZ,
    UNIQUE (owner_id, peer_id, key)
);
CREATE INDEX health_issues_owner_idx ON health_issues (owner_id, last_seen DESC);
