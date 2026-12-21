-- 0030_link_agents.sql -- a link conversation remembers which agent asked and
-- which agent was asked, so the link's agent rules can be re-checked on every
-- later message. Empty means the message named no agent.

BEGIN;

ALTER TABLE link_conversations ADD COLUMN from_agent text NOT NULL DEFAULT '';
ALTER TABLE link_conversations ADD COLUMN to_agent   text NOT NULL DEFAULT '';

COMMIT;
