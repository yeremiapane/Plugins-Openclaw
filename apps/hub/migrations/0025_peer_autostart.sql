-- 0025_peer_autostart.sql -- owner-controlled "keep this peer running across restarts" switch.
-- Default is ON; the peer reads it on every skill poll and installs or removes its own OS service.

BEGIN;

ALTER TABLE peers ADD COLUMN autostart_off BOOLEAN NOT NULL DEFAULT FALSE;
-- What the peer last reported about its own OS service: installed | removed | unavailable | error | '' (never reported).
ALTER TABLE peers ADD COLUMN service_state TEXT NOT NULL DEFAULT '';

COMMIT;
