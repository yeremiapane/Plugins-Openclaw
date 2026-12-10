-- 0010_admin_settings.sql -- one panel document for operational policy and
-- the public-edge view. The ngrok authtoken is not stored in this table.

BEGIN;

CREATE TABLE admin_settings (
    id boolean PRIMARY KEY DEFAULT TRUE CHECK (id),
    document jsonb NOT NULL,
    updated_at timestamptz NOT NULL
);

COMMIT;
