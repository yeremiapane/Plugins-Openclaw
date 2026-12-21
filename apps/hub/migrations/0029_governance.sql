-- 0029_governance.sql -- AI governance: a per-link policy, the model each agent
-- reports, and one owner-wide policy document (approved models and skills,
-- retention, masking).

BEGIN;

ALTER TABLE peer_links ADD COLUMN policy jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE owner_agents ADD COLUMN model text NOT NULL DEFAULT '';
ALTER TABLE peer_agents  ADD COLUMN model text NOT NULL DEFAULT '';

CREATE TABLE governance_policy (
    owner_id   text PRIMARY KEY REFERENCES owners(id),
    document   jsonb NOT NULL,
    updated_at timestamptz NOT NULL
);

COMMIT;
