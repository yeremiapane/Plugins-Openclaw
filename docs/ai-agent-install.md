# Installing SuperLink with an AI Agent

A guide for **any AI agent** (Claude Code, Codex, OpenClaw, Hermes, or others) that a user has asked to install the SuperLink
connector, and for users who want to know what that agent may do. There are two different roles:

- **Installing agent**: the agent that runs the installation commands (it only needs shell access).
- **Target agent**: the agent on the destination machine that will later answer questions (peer) or ask them (owner).

They can be the same agent or different ones. Installation needs neither Docker nor OpenClaw, unless your target is OpenClaw.

## Rules for the installing agent

1. **Never print, log, or put in command arguments**: the `sl1…` invite code, bearers (`SUPERLINK_A2A_BEARER`,
   `SUPERLINK_OWNER_BEARER`), tokens, passwords, or the contents of `*.key`. Pass them through environment variables or 0600 files.
2. **Prefer `superlink install` and let the user answer its prompts themselves** (it needs a real terminal; do not pipe their secrets in for them). It asks for the invite code and any password with hidden input, generates the A2A token and the dashboard password itself, and writes them only to 0600 files, so none of them has to pass through you or a command line. Do not read `agent.env`, `dashboard-password.txt` or `*.key` back.
3. **Ask the users for**: the invite code from the dashboard, the target agent's bearer, and the pairing approval. Only the owner approves a pairing.
4. **Do not** enable `SUPERLINK_SKILL_WRITE` or `SUPERLINK_AGENT_ADMIN`, and do not change `local-policy.json` on your own initiative;
   those are the machine owner's decisions.
5. Use an **https** Hub. `SUPERLINK_ALLOW_INSECURE_HUB=1` is for local testing only.
5. Do not touch production machines without users confirmation. Do not run as root on the native path.
6. If any step cannot be verified by you, say so plainly in the final report.

## Step 0: recognise the target (do not guess)

```sh
node --version                       # must be >= 22
command -v openclaw hermes claude codex   # Windows: Get-Command openclaw,hermes,claude,codex
```

| Result | Path |
|---|---|
| target is OpenClaw | A. OpenClaw plugin |
| target is Hermes | B. sidecar connector, `SUPERLINK_RUNTIME=hermes` |
| another agent with a local A2A endpoint | C. generic sidecar connector |
| Claude Code / Codex | D. skill/agent inventory only. Answering questions is **not** supported yet |
| an agent that only needs to **ask** | E. the `superlink-owner` CLI |

Ask the users if in doubt. Full matrix and status: [installation §2.0](installation.md).

## Step 1: get the package

`openclaw-superlink-<version>.tgz` from the Releases page, then verify with `sha256sum -c SHA256SUMS --ignore-missing`
(the checksums are not signed). Or build from the repository:
`cd packages/openclaw-superlink && npm ci && npm run build && npm pack`.
The one-command installer `ops/install/install-peer.*` downloads and verifies by itself.

## Path A: OpenClaw peer

```sh
openclaw plugins install ./openclaw-superlink-<version>.tgz --force --accept-capabilities --acknowledge-install-policy-warning
# restart the gateway, then (invite code from the users, not on the command line):
SUPERLINK_JOIN_TOKEN='<CODE>' openclaw superlink join
openclaw superlink status
```
If OpenClaw runs in Docker: prefix with `docker exec -u openclaw <container>` (not root, which breaks config permissions),
copy the `.tgz` with `docker cp`, and in Windows Git-Bash use `MSYS_NO_PATHCONV=1`.

## Paths B and C: a Hermes peer or another agent (no OpenClaw, no Docker)

One command (Windows, Linux, macOS):
```sh
export SUPERLINK_A2A_BEARER='<from the users, do not print>'
export SUPERLINK_JOIN_TOKEN='<invite, do not print>'
./ops/install/install-peer.sh --hub https://hub.example.com --a2a-url http://127.0.0.1:<agent-port>
```
Windows: `$env:SUPERLINK_JOIN_TOKEN` and `$env:SUPERLINK_A2A_BEARER`, then `.\ops\install\install-peer.ps1 -Hub https://… -A2aUrl http://127.0.0.1:<port>`. An https `-Package` also needs `-Sha256`.

Manual (full control): see [installation §2.4e](installation.md). For Hermes add `SUPERLINK_RUNTIME=hermes`
([§2.4b](installation.md)). Requirement for the target agent: it answers `SendMessage` and `GetTask` at `<SUPERLINK_A2A_URL>/a2a/v1` with a Bearer.
Test first that the endpoint is alive before `join`; if there is no A2A endpoint, this path **cannot** be used.

## Path D: Claude Code / Codex (inventory)

```sh
export SUPERLINK_HUB_URL=https://hub.example.com
export SUPERLINK_OWNER_BEARER='<from the users>'
superlink-inventory --watch
```
This gives the dashboard a list of agents and skills. Tell the users clearly that this is **not** an answering connector.

## Path E: an agent as an asker

With `SUPERLINK_HUB_URL` and `SUPERLINK_OWNER_BEARER`: `superlink-owner peers`, then `superlink-owner ask <peerId> "<question>"`
(JSON output). In OpenClaw, the tools `superlink_ask`, `superlink_peers`, `superlink_check`, `superlink_followup` do the same thing
([commands §3](commands.md#3-openclaw-agent-tools-called-by-the-ai-agent-not-typed)).

## After `join`: wait for the owner

The pairing becomes active **only after the owner approves it** in the dashboard and matches the fingerprint over another channel. Do not try to get around this.

| Check | Expected |
|---|---|
| `superlink-peer status` (or `openclaw superlink status`) | paired, peerId filled in |
| peer log (`~/.openclaw/superlink/peer.log`) | connection to the Hub succeeded |
| dashboard (users) | the peer shows as online |

Autostart (ask the users first): `superlink-peer service install --start`.

## If it fails

| Symptom | Action |
|---|---|
| `join requires an https:// Hub URL` | ask for the correct https URL; do not enable insecure mode |
| invite rejected or expired | ask for a new code (single-use, `HUB_INVITE_TTL`) |
| `join` says "paired, but this peer cannot answer yet" | `join` could not find the local agent or its token; start the agent, or set `SUPERLINK_A2A_URL` / `SUPERLINK_A2A_BEARER` (Hermes: its `A2A_BEARER_TOKEN`) and run `superlink link` |
| `run requires --a2a-url …` or bearer | set `SUPERLINK_A2A_URL` and `SUPERLINK_A2A_BEARER` |
| the A2A endpoint does not answer | the target agent is not running or does not support A2A; stop and report |
| the OpenClaw plugin does not load | restart the gateway; `openclaw plugins inspect openclaw-superlink` |
| OpenClaw config permissions broken | rerun as the `openclaw` user, not root |

More: [troubleshooting.md](troubleshooting.md). At the end, report to the users: the installed version, the path used, the `status` result,
what is still waiting for approval, and what could not be verified. Do not include secrets.
