-- 0026_skill_packages.sql -- skill archives uploaded by an admin, kept briefly so the chosen
-- machine can download them. Bytes live in the blob store; this table binds each package to
-- its owner and its expiry. Rows and blobs are swept after expires_at.
BEGIN;

CREATE TABLE skill_packages (
    id         TEXT PRIMARY KEY,
    owner_id   TEXT NOT NULL,
    sha256     TEXT NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX skill_packages_expiry ON skill_packages (expires_at);

COMMIT;
