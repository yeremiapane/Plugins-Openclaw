-- Admin-authored permission for two peers of the same owner to talk to each
-- other through the Hub. A link is one row per unordered pair (peer_a < peer_b);
-- direction says who may START a conversation. It grants no write or update
-- right: the Hub only relays questions and answers, and every one is audited.
CREATE TABLE peer_links (
    id         TEXT PRIMARY KEY,
    owner_id   TEXT NOT NULL REFERENCES owners(id),
    peer_a     TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    peer_b     TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    direction  TEXT NOT NULL CHECK (direction IN ('a_to_b', 'b_to_a', 'both')),
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    CHECK (peer_a < peer_b),
    UNIQUE (owner_id, peer_a, peer_b)
);

-- Which conversations were started by a peer (through a link) instead of by
-- the owner. The conversation itself is a normal owner-scoped conversation
-- whose target is the receiving peer; this row remembers who asked.
CREATE TABLE link_conversations (
    conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    owner_id        TEXT NOT NULL REFERENCES owners(id),
    link_id         TEXT NOT NULL,
    from_peer_id    TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    to_peer_id      TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX link_conversations_from_idx ON link_conversations (from_peer_id, created_at DESC);
