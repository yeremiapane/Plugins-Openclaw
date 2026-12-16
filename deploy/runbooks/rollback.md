# Runbook: Rollback a bad Hub deploy or migration

## Deployment shape (what you're actually rolling back)

`deploy/compose.yaml` runs three services: `hub` (built locally from
`apps/hub/Dockerfile`, context = repo root), `postgres:17-alpine` (named
volume `superlink_pgdata`), and `ngrok` (public tunnel to `hub` only).

**Known gap: there is no pinned/pulled image tag today.** `hub.build:` always
builds from whatever source is on disk at `docker compose build` time — there
is no `image:`/digest reference to swap and no container registry wired up.
`docs/design/06-DEPLOYMENTS.md`'s production checklist calls for "Image diganti
pinned version/digest," but `deploy/compose.yaml` does not implement that yet.
So a "rollback" here means **reverting the source tree and rebuilding**, not
swapping an image tag. If you want true tag-based rollback, that is a
follow-up (push tagged images to a registry, add `image:` to compose.yaml) —
not something this runbook can honestly describe as already working.

Hub migrations auto-apply on every startup (`main.go` calls
`postgres.Migrate(ctx, pg.Pool())` before serving), tracked in a
`schema_migrations(version, applied_at)` table. `Migrate()` only ever walks
forward through `migrations.Files` in order and skips anything already
recorded — there is no down/rollback function anywhere in
`apps/hub/internal/storage/postgres/migrate.go`, and no `*_down.sql` files
exist in `apps/hub/migrations/`.

## Rolling back a bad Hub code deploy

1. Confirm the Hub is actually broken: `curl $HUB/readyz`, check container
   logs (`docker compose logs -f hub`), check `audit_events` for an unexpected
   spike in `decision='deny'`.
2. Identify the last known-good commit/ref for `apps/hub` (and `packages/protocol`,
   its sibling module — the Dockerfile build context is the repo root so both
   move together).
3. Check out that ref in the working tree used to build (a plain `git checkout
   <ref>` of the whole repo, since there's no separate release branch/tag
   convention established yet).
4. Rebuild and redeploy just the Hub (Postgres/ngrok are untouched):
   ```
   cd deploy
   docker compose --env-file .env build hub
   docker compose --env-file .env up -d hub
   ```
5. Before you roll back, check what schema state the bad deploy left behind:
   ```
   docker compose --env-file .env exec postgres \
     psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
     -c "SELECT version, applied_at FROM schema_migrations ORDER BY applied_at;"
   ```
   Rolling back the Hub **binary** does NOT roll back the schema — `Migrate()`
   never un-applies anything, and an older binary still starts against a
   newer schema (it simply never references columns/tables it doesn't know
   about).
6. After rollback: `curl $HUB/readyz`, run a smoke check
   (`superlink-owner peers` / `pairings`), confirm `schema_migrations` is
   unchanged, watch logs for a few minutes.

## Is it safe to roll back the binary against the current schema?

Read all three migrations in `apps/hub/migrations/`. Every one of them is
**additive-only**, so an older Hub binary is schema-compatible with a newer
database:

- `0001_init.sql` — initial `CREATE TABLE`s only (nothing to compare against).
- `0002_owner_keys.sql` — adds a brand-new table (`owner_keys`) plus one
  partial unique index. Older code that never queries `owner_keys` is
  unaffected.
- `0003_delivery_reliability.sql` — `ALTER TABLE deliveries ADD COLUMN
  ack_deadline_at`, `exec_state TEXT NOT NULL DEFAULT 'RECEIVED'`,
  `quarantined BOOLEAN NOT NULL DEFAULT FALSE`, plus one partial index. All
  three new columns have defaults, so an older binary's `INSERT`s (which
  don't mention them) still succeed, and its `SELECT`s (explicit column
  lists, e.g. the old narrower `deliveryCols`) simply never reference them.

**So for these 3 migrations specifically, rolling back the Hub binary while
the DB stays on the latest schema is safe** — no down-migration is actually
needed for what exists today.

## Explicit warning: no down-migration tooling exists

This is a real, not hypothetical, gap:

- No `*_down.sql` files anywhere in `apps/hub/migrations/`.
- `migrate.go`'s `Migrate()` has no "apply N steps down" / "revert" entrypoint
  — it is forward-only by design (`for _, name := range migrations.Files`).
- If a **future** migration is destructive (`DROP COLUMN`, `DROP TABLE`,
  `ALTER ... NOT NULL` tightening, a `RENAME`, a backfill that can't be
  un-done), there is currently no mechanism in this repo to revert it short
  of:
  1. Restoring from a Postgres backup taken before that migration ran (see
     `restore.md`), accepting the data-loss window back to that backup, **or**
  2. Hand-writing and manually executing the inverse SQL yourself, then
     `DELETE FROM schema_migrations WHERE version='000X_....sql'` so
     `Migrate()` will consider it unapplied again — this path is untested and
     unreviewed by anything in this codebase; treat it as a last resort, not
     a supported operation.
- **Recommendation for whoever writes the next migration**: add a paired
  `000X_..._down.sql` (or equivalent) and a `Migrate` mode that can apply it,
  *before* shipping anything that isn't purely additive. Nothing shipped so
  far has forced this, which is why it hasn't been built yet.

## Checklist

- [ ] Confirmed the regression (logs / `/readyz` / audit spike) before acting.
- [ ] Captured `schema_migrations` state pre- and post-rollback.
- [ ] Reverted source ref, rebuilt `hub` image, redeployed only `hub`.
- [ ] Confirmed the 3 existing migrations are additive (no manual schema
      surgery needed for this rollback).
- [ ] If this ever involves a destructive migration: took a fresh backup
      first and read `restore.md`.
