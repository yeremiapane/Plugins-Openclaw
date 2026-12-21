# Configuration and Database Migration

A summary of the policy. Detailed per-version steps are in [docs/upgrading.md](../upgrading.md).

## Database

- Ordered SQL migrations in `apps/hub/migrations` (`0001` … `0025`) are embedded in the Hub binary and run
  **automatically when the Hub starts** (log `migrations applied`). There is no manual step.
- Migrations are **forward-only and additive** within one MINOR; there is no automatic down-migration.
  Going back to an older version means restoring from a backup ([restore runbook](../../deploy/runbooks/restore.md)).
- **Always back up before upgrading.** Never run `docker compose down -v` during an upgrade.
- A new Hub with a higher schema must not be run again with an old Hub against the same database
  without restoring a backup.

## Configuration

- Every change to a variable's name/format is recorded in the CHANGELOG (*Changed*/*Deprecated*) and
  [upgrading.md](../upgrading.md). Old names are kept as a fallback according to [DEPRECATION](DEPRECATION.md).
- `hub.env`/`dashboard.env`/`service.env` files created by an installer are **never overwritten**; the installer stops if
  they already exist. Migrate these files manually following upgrading.md.
- Peer configuration files (`peer.json`, `local-policy.json`) are read tolerantly of new fields.
