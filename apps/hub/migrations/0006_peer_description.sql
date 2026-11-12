-- 0006_peer_description.sql -- owner-authored peer description for natural
-- topic-based routing (peer never writes this field itself).

BEGIN;

ALTER TABLE peers ADD COLUMN description TEXT;

COMMIT;
