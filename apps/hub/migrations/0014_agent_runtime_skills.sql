-- Read-only inventory (management phase 1): which runtime an agent lives in
-- and which skills it exposes. Informational only; nothing here grants access.
ALTER TABLE owner_agents ADD COLUMN runtime TEXT NOT NULL DEFAULT 'openclaw';
ALTER TABLE owner_agents ADD COLUMN skills  JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE peer_agents  ADD COLUMN runtime TEXT NOT NULL DEFAULT '';
ALTER TABLE peer_agents  ADD COLUMN skills  JSONB NOT NULL DEFAULT '[]'::jsonb;
