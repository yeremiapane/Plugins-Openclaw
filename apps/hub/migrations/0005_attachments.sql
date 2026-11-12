-- 0005_attachments.sql -- media/file attachment metadata (ADR-009).
--
-- Attachment bytes themselves live outside PostgreSQL (see internal/blobstore);
-- this table only tracks metadata plus the blob_key pointer. The row is always
-- inserted with status=pending_upload BEFORE any blob bytes are written, so a
-- crash mid-upload leaves at most an orphaned DB row (cleaned up by the TTL
-- sweep via status+expires_at), never an orphaned, unreferenced blob.

BEGIN;

CREATE TABLE attachments (
    id              TEXT PRIMARY KEY,
    owner_id        TEXT NOT NULL REFERENCES owners(id),
    peer_id         TEXT NOT NULL REFERENCES peers(id),
    conversation_id TEXT NOT NULL REFERENCES conversations(id),
    message_id      TEXT REFERENCES messages(id),
    direction       TEXT NOT NULL CHECK (direction IN ('owner_to_peer', 'peer_to_owner')),
    mime_type       TEXT NOT NULL,
    name            TEXT NOT NULL,
    size_bytes      BIGINT NOT NULL CHECK (size_bytes >= 0),
    sha256          BYTEA,
    blob_key        TEXT NOT NULL,
    status          TEXT NOT NULL CHECK (status IN ('pending_upload', 'stored', 'expired')),
    expires_at      TIMESTAMPTZ NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_attachments_peer_conversation ON attachments (peer_id, conversation_id);
CREATE INDEX idx_attachments_owner_conversation ON attachments (owner_id, conversation_id);
CREATE INDEX idx_attachments_status_expiry ON attachments (status, expires_at);

COMMIT;
