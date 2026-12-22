# Command Reference

All commands and tools that actually exist in the code (verified from the source, not from the design).
Note: the `/superlink invite|approve|…` format and `openclaw superlink approve-local` in
[docs/design/06](design/06-DEPLOYMENTS.md) are an **early design and do not exist**. This page is what applies.

Environment variables: [configuration.md](configuration.md). Secrets (bearers, tokens, invite codes) must **not** be given
as command arguments; use environment variables or files.

> **Not OpenClaw-specific.** Sections 2 (`superlink-peer`), 4 (`superlink-owner`), 5, 6, 7 and 8 are standalone CLIs that any agent with shell access can use. Only sections 1 and 3 (the `openclaw superlink` commands and the `superlink_*` tools) are specific to the OpenClaw plugin. Agent map: [installation §2.0](installation.md).

## 1. Commands inside OpenClaw (peer): `openclaw superlink …`

Registered by the plugin through `registerCli`. Same as `superlink-peer` below.

| Command | Purpose |
|---|---|
| `openclaw superlink join <CODE>` | join with an `sl1…` invite code from the dashboard; creates the peer key and waits for owner approval |
| `openclaw superlink status` | identity and pairing status |
| `openclaw superlink manage [on\|off\|status] [--agents]` | whether the dashboard admin may change this machine's agent settings and skills (asked once at `join`, default off; takes effect without a restart) |
| `openclaw superlink leave` | deletes the local identity (key and metadata) |

## 2. `superlink-peer` (peer CLI, on the peer machine)

| Command | Purpose |
|---|---|
| `join <CODE>` | as above. Afterwards it finds the local agent (OpenClaw :18789, Hermes :9900), registers/takes its A2A token and saves URL + token in `agent.env` (0600). The old form `join --token <T> --hub <URL>` is still supported (deprecated) |
| `link [--a2a-url <url>]` | link a peer that is already paired to its local agent (same as the last step of `join`) |
| `manage [on\|off\|status] [--agents]` | allow or forbid remote changes to this machine's agent settings and skills; writes `local-policy.json`, audited, no restart needed |
| `status` | status |
| `leave` | delete the local identity |
| `run [--a2a-url <url>] [--heartbeat-ms N] [--backoff-base-ms N] [--backoff-max-ms N] [--a2a-timeout-ms N]` | run the peer in the foreground (WSS connection to the Hub). The A2A bearer comes only from `SUPERLINK_A2A_BEARER` |
| `service install [--start]` | register OS autostart (HKCU Run key on Windows, systemd `--user`, launchd) |
| `service uninstall [--stop]` | remove autostart |
| `service status` | service status |

`join` rejects a non-https Hub URL unless `SUPERLINK_ALLOW_INSECURE_HUB=1` (dev only).

## 3. OpenClaw agent tools (called by the AI agent, not typed)

Other agents use the equivalents through the `superlink-owner` CLI (section 4): `peers`, `ask`, `describe`, `pairings`, and so on.

Registered by the plugin. Owner tools are only active when `SUPERLINK_ROLE=owner`; every call is checked by
`assertInvocationCurrent` (it refuses when the context is no longer valid).

| Tool | Side | Input | Purpose |
|---|---|---|---|
| `superlink_peers` | owner | — | list peers (id, label, status, description) to choose a peer |
| `superlink_ask` | owner | `peerId`, `question`, `attachments?` | open a new conversation and **wait for the answer** (up to 20 minutes; `timedOut: true` if exceeded). One open question per peer |
| `superlink_followup` | owner | `conversationId`, `question`, `attachments?` | continue an already open conversation (do not call `superlink_ask` again for the same topic) |
| `superlink_check` | owner | `conversationId?`, `peerId?`, `wait?` | check status once; without `conversationId` uses the latest conversation; `wait: true` waits for the answer (max 10 minutes) |
| `superlink_describe` | owner | `peerId`, `description` | set the peer description (an empty string clears it) for topic routing |
| `superlink_attach` | peer | `conversationId`, `turnId`, `path` | attach a file from the local workspace to the active turn's answer |

`attachments[]`: `{ mimeType, bytes, name? }`. `superlink_attach` only reads files inside the peer workspace
(`SUPERLINK_WORKSPACE_ROOT` + `SUPERLINK_ATTACH_EXTRA_ROOTS`).

The plugin adds a guidance section to the agent's `AGENTS.md` (peer: "SuperLink A2A Peer Replies"; owner: ask guidance).
Disable it with `SUPERLINK_SKIP_AGENTS_MD=1`, change the location with `SUPERLINK_AGENTS_MD_PATH`.

## 4. `superlink-owner` (owner CLI)

Needs `SUPERLINK_HUB_URL` and `SUPERLINK_OWNER_BEARER`; the owner key is in `SUPERLINK_CONFIG_DIR` (default `~/.openclaw/superlink-owner`).
Output is JSON.

| Command | Purpose |
|---|---|
| `whoami` | owner identity and public key (for `HUB_OWNER_PUBLIC_KEY`) |
| `invite <label>` | create an invite |
| `peers` | list peers |
| `pairings [pairingId]` | list/detail pairings |
| `approve <pairingId> <expectedBFingerprint>` | approve a pairing (the peer fingerprint must match the one that was verified) |
| `reject <pairingId> <reason…>` | reject |
| `revoke <peerId> <reason…>` | revoke a peer |
| `describe <peerId> [description…]` | set/clear the description |
| `ask <peerId> <question…>` | ask a peer from the terminal |
| `answer <clarificationMessageId> <conversationId> <requestId> <answer…>` | answer a peer's clarification request |

## 5. `superlink-admin` (native Hub + dashboard installer)

```
superlink-admin setup (--bin-dir <dir> | --release-tag vX.Y.Z | --ref <tag|commit> [--source-sha256 H] | --source-dir <repo>)
    [--pg-url <url>] [--pg-port 55432] [--dir <folder>] [--public-url <https://…>]
    [--hub-port N] [--admin-port N] [--dash-port N] [--repo <owner/repo>] [--no-service]
```
Detail: [installation §1.6](installation.md). Dashboard password: a no-echo prompt, `SUPERLINK_DASHBOARD_PASSWORD`, or stdin.

## 6. `superlink-inventory`

Publish the Claude Code and Codex agents/skills on this machine to the Hub. Needs `SUPERLINK_HUB_URL` and `SUPERLINK_OWNER_BEARER`.
`superlink-inventory` runs once; `--watch` repeats every 10 minutes and applies queued skill commands
(needs the owner key).

## 7. Go binaries

| Binary | Command | Purpose |
|---|---|---|
| `superlink-hub` | (no subcommand) | run the Hub; all configuration through env; automatic migrations |
| `superlink-dashboard` | (no subcommand) | run the dashboard |
| | `hashpw` | create a login password hash (read without echo) |
| | `genkey <file>` | create the write-action signing key; prints the public key |
| | `pki <folder>` | create the CA, server and client mTLS certificates (the CA key is discarded) |
| `superlink-peerconsole` | (no subcommand) | the peer's local console on `127.0.0.1:8099` |

## 8. Installers and repository scripts

| Command | Purpose |
|---|---|
| `ops/install/install-hub.sh` / `.ps1` | install a native Hub (`--owner-public-key`, `--pg-url`, `--binary`, `--no-service`) |
| `ops/install/install-peer.sh` / `.ps1` | install the peer plugin + join + autostart (`--token --hub --a2a-url --package`) |
| `ops/peer/install-peer.sh <tgz>` | peer on a Linux server with systemd |
| `make build\|test\|test-race\|vet\|fmt\|tidy\|migrate` | Go build and tests |
| `npm run build\|typecheck\|test` (in `packages/openclaw-superlink`) | plugin build and tests |
| `bash scripts/check-version.sh [tag]` | check version consistency |
| `bash scripts/release-notes.sh X.Y.Z` | print release notes from the CHANGELOG |
| `bash scripts/check-links.sh` | check relative Markdown links |
| `docker compose [--profile dashboard] up -d --build` (in `deploy/`) | run the Docker stack |
