# Runbook: Restore from a bad state

Two independent things this covers: restoring the Postgres database from a
backup, and recovering deliveries that are stuck `in_flight` or quarantined.

## Postgres backup / restore

**Known gap: no backup automation exists in this repo.** There is no backup
script, no cron, no encryption step anywhere under `deploy/` or `apps/hub/`.
`docs/design/06-DEPLOYMENTS.md` §11 calls for "encrypted dump/physical PostgreSQL
backup + tested restore," but that is a planning document, not something
implemented yet. The procedure below is the plain `pg_dump`/`pg_restore`
baseline against the compose Postgres volume — treat it as the floor, not a
substitute for building real automation (scheduling, encryption, offsite
copy) before relying on this in production.

### Backup

```
cd deploy
mkdir -p backups
docker compose --env-file .env exec -T postgres \
  pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc \
  > "backups/superlink-$(date -u +%Y%m%dT%H%M%SZ).dump"
```
`-Fc` (custom format) is required for `pg_restore` below. Verify the dump is
non-trivial (`ls -la backups/`, file size sanity-check) before trusting it.
Nothing here encrypts the dump at rest — if that matters for your deployment,
pipe through `gpg --encrypt` yourself and store the key separately; this repo
provides no help for that today.

### Restore

Restoring overwrites data, so stop the Hub first so nothing writes to the
database mid-restore:

```
cd deploy
docker compose --env-file .env stop hub

docker compose --env-file .env exec -T postgres \
  pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists \
  < backups/superlink-<timestamp>.dump

docker compose --env-file .env up -d hub
```

When `hub` comes back up, `main.go` runs `postgres.Migrate()` automatically
before serving. This is idempotent and safe against a restored backup:
- Restoring a dump taken **after** all current migrations were applied:
  `schema_migrations` already has every row; `Migrate()` no-ops.
- Restoring an **older** dump (taken before a later migration shipped):
  `Migrate()` will apply the missing migration(s) on this startup, same as a
  fresh deploy. Because the 3 existing migrations are additive-only (see
  `rollback.md`), this is safe for what exists today.

Check `/readyz` and run a smoke check (`superlink-owner peers`) after restore.

## Recovering stuck or quarantined deliveries

### What's automatic today

`delivery.Service.Run(ctx)` (started as a goroutine in `main.go`) ticks every
`PollInterval` (default 1s, not currently env-configurable) and, every cycle,
first calls `ReclaimStuck` before claiming new work (`worker.go RunOnce`):

- `ReclaimStuckInFlight` (SQL in `postgres.go`) flips any row where
  `state='in_flight' AND quarantined=FALSE AND ack_deadline_at IS NOT NULL AND
  ack_deadline_at <= now()` back to `pending` (with `attempt_count+1`), so the
  very next poll tick can redispatch it. The ack deadline is
  `HUB_DELIVERY_ACK_TIMEOUT` after dispatch (config default 30s; **this
  variable is not currently listed in `deploy/.env.example`**, so a deployment
  using that file as-is runs on the 30s code default — add it explicitly if
  you need a different value).
- If `attempt_count >= HUB_DELIVERY_MAX_ATTEMPTS` (default 10) when reclaimed,
  it dead-letters instead of retrying again.

So a delivery that was sent but never acked should self-heal automatically
within roughly `ack_timeout + poll_interval` (~31s with defaults) **once the
target peer is reachable again** — no operator action needed in the common
case.

### What to check if a delivery still looks stuck beyond that window

```sql
SELECT id, target_peer_id, state, attempt_count, ack_deadline_at,
       exec_state, quarantined, last_error, created_at
FROM deliveries
WHERE state = 'in_flight'
ORDER BY ack_deadline_at NULLS FIRST;
```

- **`ack_deadline_at IS NULL` while `state='in_flight'`** — this row will
  NEVER be picked up by `ReclaimStuckInFlight` (its query requires
  `ack_deadline_at IS NOT NULL`). Reading `delivery/worker.go dispatchOne`:
  `MarkSent` (which stamps the ack deadline) runs *after* `SendToPeer`
  succeeds; if `MarkSent` itself fails, the code only logs
  `"delivery mark-sent failed"` and moves on — the row is left `in_flight`
  with no deadline and is permanently stuck until someone intervenes
  manually. **This is a real, undocumented gap, not a hypothetical one.**
  Recovery today is manual: either re-run `MarkSent`-equivalent SQL to give
  it a deadline (`UPDATE deliveries SET ack_deadline_at = now() + interval '1
  second' WHERE id = '<id>';` and wait for the next reclaim tick), or directly
  reset it to pending (`UPDATE deliveries SET state='pending',
  next_attempt_at=now(), ack_deadline_at=NULL WHERE id='<id>';`).
- **`quarantined = true`** — this delivery was marked `UNKNOWN` by
  `delivery.Service.ReconcileUnknown` and is deliberately excluded from both
  `ClaimDue` and `ReclaimStuckInFlight` forever, by design (fail-closed:
  auto-rerun must not silently duplicate an indeterminate native execution).
  **Known gap: there is no code path to un-quarantine a delivery.** Grep the
  whole Hub: `ReconcileUnknown` itself has zero production callers (not
  wired into any HTTP handler, CLI command, or the delivery `Run` loop —
  only exercised by its own unit tests), and there is no
  `UnQuarantine`/`ClearQuarantine`/reconcile-resolution method anywhere in
  `domain.DeliveryRepo` or `delivery.Service`. In practice this means
  quarantine essentially never happens today in the running Hub (nothing
  calls it), but if it ever does get wired up later, recovering a quarantined
  row today requires a manual SQL statement — there is no supported API:
  ```sql
  UPDATE deliveries
     SET quarantined = FALSE, exec_state = 'RECEIVED',
         state = 'pending', next_attempt_at = now(), ack_deadline_at = NULL
   WHERE id = '<id>';
  ```
  Treat this as an operator-only break-glass action, not a reviewed
  procedure — it bypasses the exact "don't silently duplicate an unknown
  outcome" invariant `ReconcileUnknown`'s own doc comment describes, so only
  do it once you've independently confirmed (e.g. with the peer operator)
  that the original turn did NOT actually complete twice.
- **Target peer genuinely unreachable** — `SendToPeer` returns
  `ErrPeerNotConnected` and the row is rescheduled with backoff
  (`HUB_DELIVERY_RETRY_BASE_BACKOFF`/`HUB_DELIVERY_RETRY_MAX_BACKOFF`,
  defaults 1s/5m) rather than stuck `in_flight` — check `deliveries.state`;
  this case shows up as `pending` with a future `next_attempt_at` and a
  growing `attempt_count`, not `in_flight`. Confirm the peer's `status` is
  `active` and it has reconnected (`GET /v1/peers`, Hub logs for
  `"peer connected"`).

### Checklist

- [ ] Confirmed whether deliveries are `in_flight` (ack problem) or `pending`
      with growing `attempt_count` (transport/peer-reachability problem) —
      different causes, different fixes.
- [ ] For `in_flight` with `ack_deadline_at` set: waited at least
      `ack_timeout + poll_interval`; automatic reclaim should have acted.
- [ ] For `in_flight` with `ack_deadline_at` NULL: manual SQL intervention
      required (known gap, no automatic recovery exists).
- [ ] For `quarantined = true`: confirmed with the peer/operator that the
      original turn did not double-execute before manually clearing it (known
      gap, no reconciliation API exists).
- [ ] Took a fresh backup before any manual `UPDATE` against `deliveries`.
