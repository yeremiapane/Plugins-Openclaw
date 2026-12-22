# Upgrade Guide

General rule: **back up the database → upgrade the Hub → upgrade the dashboard → upgrade peers**. A new Hub serves old peers
within one MAJOR ([API_VERSIONING](policies/API_VERSIONING.md)); a new peer against an old Hub is not guaranteed.

## Standard procedure

1. Read the section for the target version below and the [CHANGELOG](../CHANGELOG.md).
2. Back up the database ([restore runbook](../deploy/runbooks/restore.md)). Do **not** run `docker compose down -v`.
3. Hub + dashboard:
   - Docker: `cd deploy && docker compose --profile dashboard build hub dashboard && docker compose --profile dashboard up -d hub dashboard`
   - Native: replace the binaries (`superlink-admin setup --release-tag vX.Y.Z` into a new `--dir`, or download the binaries and restart the services).
4. Database migrations run automatically when the Hub starts; confirm the `migrations applied` log, then `/readyz` = 200.
5. Peers: install the new tgz (`openclaw plugins install … --force`) or rerun `install-peer.*`, then restart the gateway.
6. Verify ([installation §3](installation.md)).

## Rollback

1. Stop the Hub. 2. Restore the database backup (migrations cannot be reversed). 3. Run the previous version's artifacts.
4. Install the previous plugin version if needed. Details: [rollback runbook](../deploy/runbooks/rollback.md).

## Per version

### 1.28.3 → 1.28.4

No database migration, no configuration change. Update the plugin on each OpenClaw peer. A newly joined peer now shows its
agent within seconds of the owner's approval instead of up to ten minutes later.

New: the settings file and skills folder of OpenClaw and Hermes are found by themselves, and `join` asks the machine's owner
once whether the dashboard may change this machine (default no). On a peer that is already joined nothing is asked and
nothing changes; run `superlink manage on` there when the dashboard Configuration page should be able to change settings.

### 1.28.2 → 1.28.3

No database migration, no configuration change. Update the plugin on each peer. After this version `join <CODE>` links the
OpenClaw or Hermes on the same machine by itself (see [installation](installation.md) §2.0b), so a new peer needs no manual
`SUPERLINK_A2A_URL` / `SUPERLINK_A2A_BEARER`. A peer that you already configured by hand keeps working unchanged. Run
`superlink link` (or `openclaw superlink link` inside the OpenClaw container) on a peer that is already paired but offline with
"SUPERLINK_A2A_URL is not set" in the log; it does the same linking without a new invite code.

### 1.27.x → 1.28.0 (also 1.28.1 and 1.28.2)

Database migrations `0026` to `0030` run automatically when the Hub starts and cannot be reversed, so back up first. They add
skill packages, health issues, peer links, governance and agent-level links.

The dashboard now has **one account, the admin** (`DASH_ADMIN_USER`). The viewer and operator roles and user registration are
removed. If your `users.json` lists other accounts they are ignored (a warning is logged) and only the admin can sign in.

Configurations that are **now rejected** when unsafe:

| Change | Who is affected | Action |
|---|---|---|
| `HUB_BIND_ADDR` defaults to `127.0.0.1:8080` | native Hubs that relied on the default to accept outside connections | set `HUB_BIND_ADDR` explicitly (compose already does) |
| Admin listener TLS requires mTLS | Hubs with `HUB_ADMIN_TLS_*` but no `HUB_ADMIN_TLS_CLIENT_CA_FILE` | set the client CA; generate it with `dashboard pki <dir>` |
| https `DASH_HUB_URL` requires a client certificate | dashboards without `DASH_HUB_CLIENT_CERT_FILE/KEY_FILE` | set both |

The bundled Docker Compose install and `superlink-admin setup` are not affected. The 1.27.x plugin should remain compatible
with Hub 1.28 (expected; verify before release). Peer links and agent-level links need the 1.28 plugin on the peers that use them.

### Before 1.27.0 → 1.27.0

`OPENCLAW_SUPERLINK_*` variables → `SUPERLINK_*`. The old names are still read; old configurations keep working. For peers,
use `SUPERLINK_PEER_CONFIG_DIR` and `SUPERLINK_PEER_HUB_URL`. Regenerated autostart service files
keep only allowlisted keys.
