-- 0011_backfill_topic.sql -- give existing conversations a readable topic.
-- New conversations get one from their first question; this fills the old
-- rows from the first QUESTION message. Idempotent: only empty topics change.

BEGIN;

UPDATE conversations c
SET topic_key = left(regexp_replace(first_q.txt, '[[:space:][:cntrl:]]+', ' ', 'g'), 60)
FROM (
    SELECT DISTINCT ON (m.conversation_id) m.conversation_id, trim(m.body_json->>'text') AS txt
    FROM messages m
    WHERE m.kind = 'QUESTION' AND jsonb_typeof(m.body_json) = 'object'
    ORDER BY m.conversation_id, m.created_at
) first_q
WHERE c.id = first_q.conversation_id AND c.topic_key = '' AND coalesce(first_q.txt, '') <> '';

COMMIT;
