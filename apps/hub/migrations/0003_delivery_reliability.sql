-- 0003_delivery_reliability.sql — delivery-reliability hardening columns.
--
-- Three durable additions to the outbox row (Wave C review follow-ups):
--   * ack_deadline_at — stamped when a dispatch succeeds; once it elapses with
--     no ACK the delivery is reclaimed and redelivered (safe because the
--     delivery id is deterministic and the peer side is idempotent).
--   * exec_state      — the Hub-tracked execution lifecycle (RECEIVED/RUNNING/
--     COMPLETED/UNKNOWN), persisted so it survives a restart.
--   * quarantined     — an UNKNOWN-reconciled delivery is blocked from auto-
--     dispatch; persisting it (rather than keeping it only in process memory)
--     keeps the block in force across restarts and lets the claim queries
--     exclude it in-query.

BEGIN;

ALTER TABLE deliveries
    ADD COLUMN ack_deadline_at TIMESTAMPTZ,
    ADD COLUMN exec_state      TEXT NOT NULL DEFAULT 'RECEIVED'
                                   CHECK (exec_state IN ('RECEIVED', 'RUNNING', 'COMPLETED', 'UNKNOWN')),
    ADD COLUMN quarantined     BOOLEAN NOT NULL DEFAULT FALSE;

-- Drives ReclaimStuckInFlight: find in_flight rows whose ack deadline has
-- passed. Partial index keeps it small (only live, deadline-bearing rows).
CREATE INDEX idx_deliveries_ack_deadline ON deliveries (ack_deadline_at)
    WHERE state = 'in_flight' AND quarantined = FALSE;

COMMIT;
