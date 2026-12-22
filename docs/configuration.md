# Configuration

All configuration is through **environment variables**; no secret value is hardcoded. The full list and the
Hub defaults are in `apps/hub/internal/config/config.go`, and a worked example is in `deploy/.env.example`.
The tables below list the settings changed most often.

> **Secrets** (marked 🔒) must never go into Git, chat, or tickets. Env files must be readable by the owner only (`chmod 600`).
> Changes that make an old configuration fail are recorded in [upgrading.md](upgrading.md).

## Hub (`apps/hub`)

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` 🔒 | — (required) | PostgreSQL 14+ connection |
| `HUB_BIND_ADDR` | `127.0.0.1:8080` | public listener address (peer WSS + REST). **Loopback by default**; change it explicitly when needed |
| `HUB_PUBLIC_URL` | `http://localhost:8080` | URL used by peers. Outside loopback it **must be https** |
| `HUB_OWNER_ID` | — (required) | the single owner's ID |
| `HUB_OWNER_API_TOKEN_SHA256` 🔒 | — (required) | SHA-256 of the owner API token (the token itself is not stored in the Hub) |
| `HUB_OWNER_GRANT_SECRET` 🔒 | — (required) | HMAC secret for enrollment grants (`openssl rand -base64 48`) |
| `HUB_OWNER_PUBLIC_KEY` | — (required) | the owner's Ed25519 public key (base64url); from `superlink-owner whoami` |
| `HUB_INVITE_TTL` | `10m` | invite lifetime |
| `HUB_PAIRING_TTL` | `30m` | lifetime of a pairing that has not been approved |
| `HUB_TURN_TIMEOUT` | `20m` | limit for one conversation turn |
| `HUB_PEER_QPS` | `5` | per-peer rate limit (also `HUB_PEER_BURST`, `HUB_PEER_DAILY_REQUEST_CAP`, `HUB_PEER_MAX_CONCURRENT_TURNS`) |
| `HUB_WSS_MAX_CONNECTIONS` | `1024` | maximum WSS connections (also `HUB_WSS_MAX_CONN_PER_IP`, `HUB_WSS_ACCEPT_QPS`) |
| `HUB_BINDINGS_STRICT` | `true` | agents are reachable only through explicit bindings |
| `HUB_SKILL_WRITE` | `true` | the dashboard may queue skill-write commands (a peer can still veto, see below) |
| `HUB_LOG_LEVEL` / `HUB_LOG_FORMAT` | `info` / `json` | logging; secrets are redacted |
| `HUB_METRICS_ENABLED` | `true` | metrics endpoint; on the public listener it is served only when `HUB_METRICS_TOKEN` 🔒 is set (with the admin listener on it lives there instead); `HUB_METRICS_PUBLIC` also opens it publicly |

### Admin listener (for the dashboard)

| Variable | Default | Purpose |
|---|---|---|
| `HUB_ADMIN_BIND_ADDR` | empty (disabled) | admin listener address; do not expose it to the internet |
| `HUB_ADMIN_TLS_CERT_FILE`, `HUB_ADMIN_TLS_KEY_FILE` | — | admin listener server certificate |
| `HUB_ADMIN_TLS_CLIENT_CA_FILE` | — | CA that signed the dashboard client certificate. **Required when TLS is on (mTLS)** |
| `HUB_ADMIN_ALLOWED_CIDRS` | loopback + private networks | sources allowed to connect |
| `HUB_DASHBOARD_PUBLIC_KEY` | — | Ed25519 public key for dashboard write actions; requires `HUB_PUBLIC_OWNER_ROUTES=true` and the admin listener |
| `HUB_ADMIN_ALLOW_PLAINTEXT` | `false` | for loopback development only |

## Dashboard (`apps/dashboard`)

| Variable | Default | Purpose |
|---|---|---|
| `DASH_BIND_ADDR` | `127.0.0.1:8088` | a non-loopback address requires TLS (`DASH_TLS_CERT_FILE`/`DASH_TLS_KEY_FILE`) |
| `DASH_HUB_URL` | — (required) | Hub admin listener URL. If https, a client certificate is required |
| `DASH_HUB_CA_FILE` | — | CA used to verify the Hub |
| `DASH_HUB_CLIENT_CERT_FILE`, `DASH_HUB_CLIENT_KEY_FILE` 🔒 | — | mTLS client certificate (from `dashboard pki`) |
| `DASH_HUB_TOKEN` 🔒 or `DASH_HUB_TOKEN_FILE` | — | owner bearer for the BFF; **a file is safer** than an env var |
| `DASH_SIGN_KEY_FILE` 🔒 | — | write-action signing key (`dashboard genkey <file>`) |
| `DASH_PASSWORD_HASH` / `DASH_ADMIN_USER` | — | first admin login (`dashboard hashpw`). In a Docker `.env`, double each `$` to `$$` |
| `DASH_USERS_FILE` | — | file that stores the admin password hash, so the admin can change the password in the UI |
| `DASH_ALLOWED_HOSTS` | — | list of accepted Host values (anti DNS rebinding) |
| `DASH_SESSION_TTL`, `DASH_IDLE_TTL`, `DASH_LOCKOUT`, `DASH_MAX_FAILURES` | see `config.go` | sessions and login lockout |

Subcommands: `dashboard hashpw` (reads the password without echo), `dashboard genkey <file>`, `dashboard pki <dir>`.

## Peer / plugin

New names use the `SUPERLINK_` prefix; `OPENCLAW_SUPERLINK_*` is still read ([DEPRECATION](policies/DEPRECATION.md)).

| Variable | Purpose |
|---|---|
| `SUPERLINK_PEER_HUB_URL` | Hub URL (https; http only for local dev) |
| `SUPERLINK_PEER_CONFIG_DIR` | peer identity folder. Default `~/.openclaw/superlink` |
| `SUPERLINK_A2A_URL`, `SUPERLINK_A2A_BEARER` 🔒 | endpoint and bearer of the local agent's A2A |
| `SUPERLINK_RUNTIME` | `hermes` for Hermes |
| `SUPERLINK_SKILLS_DIR`, `SUPERLINK_CONFIG_FILE` | agent skill and config locations (Hermes) |
| `SUPERLINK_SKILL_WRITE` | `0` vetoes, `1` always allows, anything else follows the Hub |
| `SUPERLINK_AGENT_ADMIN` | `1` is required for the dashboard to manage Hermes agent profiles |

`SUPERLINK_HUB_URL` and `SUPERLINK_CONFIG_DIR` (without `PEER`) are used on the **owner** side; do not use them on a peer.

### Governance (set in the dashboard, stored in the Hub's database)

Approved skills and models, audit and message retention (0 or 7 to 3650 days) and masking of the audit log are kept per owner in the `governance_policy` table, and limits per link in `peer_links.policy`. There is no environment variable: change them under System > Governance and Operations > Links ([runbook](../deploy/runbooks/dashboard.md)). The Hub applies retention when it starts and every hour.

### Peer local policy (`local-policy.json`)

In the peer config folder. It can only be changed from that machine (through `superlink-peerconsole` or by editing the file).
`{"skillWrite": false, "agentAdmin": true}`: `false` **always wins** over env and the Hub; `true` only fills in
variables that are not set. A running peer re-reads it every few seconds, so `superlink manage on|off` (which writes it)
takes effect without a restart. `join` asks once; with no terminal nothing is decided and it stays off. The local audit is in `audit.log` (without message content).

## Peer console (`superlink-peerconsole`)

| Variable | Default | Purpose |
|---|---|---|
| `PEERCONSOLE_BIND_ADDR` | `127.0.0.1:8099` | must be loopback; otherwise the process refuses to start |
| `SUPERLINK_PEER_CONFIG_DIR` | `~/.openclaw/superlink` | the peer config folder it manages |

## Files created by `superlink-admin setup` (in `--dir`, default `~/.superlink-admin`)

`hub.env`, `dashboard.env`, `owner.key`, `owner-token` (only its hash is in `hub.env`), `dash-sign.key`,
`pki/` (without the CA key), `bin/`, and `pgdata/` when a private PostgreSQL is created. All are readable by the owner only.
