-- 0008_peer_profile.sql -- owner-authored display name and tags for a peer.
-- Like description, these are never written by the peer itself. NULL = unset.

BEGIN;

ALTER TABLE peers ADD COLUMN display_name TEXT;
ALTER TABLE peers ADD COLUMN tags TEXT[];

COMMIT;
