# Admin Installation Guide

This document explains how to install SuperLink: the **Hub + dashboard** (Go code, via Docker or native) and the **plugin** (TypeScript) on an agent machine.

```
peer agent (OpenClaw / Hermes)  --WSS-->  Hub (Go)  <--mTLS 1.3--  Dashboard (Go + UI)
        openclaw-superlink plugin            |
                                          PostgreSQL
```

The version of this document follows the [VERSION](../VERSION) file. Further detail: [runbooks](../deploy/runbooks/) (dashboard, admin-listener, restore, rollback, revoke), [configuration](configuration.md), [upgrading](upgrading.md), [troubleshooting](troubleshooting.md).

**Pick a path:**

| I want to… | Path |
|---|---|
| Try it quickly / a server with Docker | 1.1–1.3 (Docker Compose) |
| Hub + dashboard without Docker (recommended for native) | **1.6** `superlink-admin setup` |
| Hub only, without Docker | 1.5 `install-hub.*` |
| Connect an agent as a peer | 2 (peer; 2.4d is one command) |
| Have an **AI agent** install it | [ai-agent-install.md](ai-agent-install.md) |
| Find a command/tool | [commands.md](commands.md) |

Default ports (all on `127.0.0.1` only): Hub `8080`, Hub admin listener `9443`, dashboard `8088`, peer console `8099`, private PostgreSQL `55432`.

## 0. Prerequisites

There are two paths. **Docker is not required**: choose one.

| Requirement | Docker path | Native path (no Docker) |
|---|---|---|
| Docker + Docker Compose v2 | required | not needed |
| PostgreSQL 14+ | included in compose | required (installed on the machine, or an existing database URL) |
| Node.js >= 22 | to build the plugin | for the peer and plugin |
| Go 1.26 | not needed | optional; without Go, binaries are downloaded from Releases |
| ngrok | optional | optional |

Native path: see **section 1.5** (admin/Hub) and **section 2.4d** (peer). Both are one command.

## 1. Hub and dashboard (Go code)

There are two Go modules: `apps/hub` and `apps/dashboard` (the React UI is in `apps/dashboard/ui`, and its build output is embedded in `apps/dashboard/web`). The Dockerfile builds everything, so **Go does not need to be installed** on the server.

### 1.1 Prepare the configuration
```sh
cd deploy
cp .env.example .env
chmod 600 .env          # this file holds secrets, never commit it
```
Minimum values:
- `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`
- `HUB_OWNER_ID`, `HUB_OWNER_API_TOKEN_SHA256` (`printf '%s' "<token>" | sha256sum`)
- `HUB_OWNER_GRANT_SECRET` (`openssl rand -base64 48`)
- `HUB_OWNER_PUBLIC_KEY` (the owner's Ed25519 public key, base64url)
- `NGROK_PUBLIC_URL`, `NGROK_AUTHTOKEN`, `NGROK_RESERVED_DOMAIN` if the Hub is exposed through ngrok

The Hub listens on `127.0.0.1:8080` by default; compose sets its own bind address. Do not use `CHANGE_ME` values. The ngrok token and database password are secrets: do not paste them into chat or tickets.

### 1.2 Start the Hub
```sh
docker compose --env-file .env up -d --build
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:18080/readyz   # 200 = ready (port per compose)
```
Database migrations run automatically when the Hub starts (log: `migrations applied`). Only the edge opens ports 80/443. The Hub and PostgreSQL stay private.

### 1.3 Start the dashboard (optional, `dashboard` profile)
1. Create the mTLS certificates between the dashboard and the Hub: `bash admin-tls/gen-certs.sh` (or `dashboard pki <folder>`, which creates a CA, server and client certificates and then discards the CA key), then follow [admin-listener](../deploy/runbooks/admin-listener.md).
2. Create the login password hash (do not put the password in a shared shell history):
   ```sh
   docker compose run --rm -T dashboard hashpw
   ```
   Put the result in `DASH_PASSWORD_HASH` (each `$` must be doubled to `$$` in `.env`). The first admin's name is in `DASH_ADMIN_USER`.
3. For write actions, create a separate signing key: `dashboard genkey <file>`. Its public key goes into `HUB_DASHBOARD_PUBLIC_KEY`, and the private key file into `DASH_SIGN_KEY_FILE`.
4. Provide the owner bearer for the BFF through `DASH_HUB_TOKEN_FILE` (a 0600 file; safer) or `DASH_HUB_TOKEN`. Because the Hub uses https/mTLS, `DASH_HUB_CLIENT_CERT_FILE` and `DASH_HUB_CLIENT_KEY_FILE` are **required** (compose already maps them from `admin-tls/`). Then:
   ```sh
   docker compose --profile dashboard up -d --build dashboard
   ```
5. The dashboard only listens on `127.0.0.1:8088`. Reach it remotely through an SSH tunnel:
   `ssh -L 8088:127.0.0.1:8088 <server>`.

The dashboard has one account, the admin (`DASH_ADMIN_USER`), and no other users or roles; the admin can change its own password in the UI. A skill install source must be `https://`, `npm:`, or a package the admin uploaded in the dashboard (a folder, `.zip`, `.tgz` or `.tar`, up to 64 MB; `.rar` is not supported, save it as `.zip`). An upload is kept on the Hub for 30 minutes and is only readable by the owner and by paired peers with their own signature.

### 1.4 Build and test without Docker (for developers)
```sh
make build        # go build both modules
make test         # go test
make vet
cd apps/dashboard/ui && npm ci && npm run build   # regenerate apps/dashboard/web
```
To update a Hub or dashboard that is already running:
```sh
cd deploy
docker compose --profile dashboard build hub dashboard
docker compose --profile dashboard up -d hub dashboard
```
Note: if `up -d` says "Running" even though the code changed, run `up -d --force-recreate hub`. Back up the database first (`runbooks/restore.md`) before a major update. How to go back is in `runbooks/rollback.md`.

### 1.5 Hub without Docker: one command (Windows/Linux/macOS)
The Hub is a single Go binary; its only dependency is PostgreSQL 14+. The installer creates random secrets, a private PostgreSQL instance (or uses your `--pg-url`), `hub.env` (readable by this user only), and registers a service, then waits for `/readyz` 200. The owner API token is shown **once** at the end.

Get the owner's public key from the owner machine: `superlink-owner whoami`.

Windows (PowerShell, no admin):
```powershell
.\ops\install\install-hub.ps1 -OwnerPublicKey <key>
# your own database:  -PgUrl "postgres://user:pass@127.0.0.1:5432/superlink?sslmode=disable"
```
Linux/macOS:
```sh
./ops/install/install-hub.sh --owner-public-key <key>
# your own database:  --pg-url 'postgres://user:pass@127.0.0.1:5432/superlink?sslmode=disable'
```
Data is in `%LOCALAPPDATA%\SuperLink` (Windows) or `~/.superlink` (Linux/macOS). Binary: built from source if Go is present, or downloaded from Releases with `SHA256SUMS` verification (the `-Binary`/`--binary` option uses your own file, `-NoService`/`--no-service` skips installing a service). The script is safe to rerun: `hub.env` is not overwritten.

Test status: Windows (PowerShell, no service) and bash in Git-Bash have been tried up to `/readyz` 200 with PostgreSQL 18. Not yet tried: autostart (HKCU Run key on Windows), systemd, launchd, real macOS, and downloads from Releases (the `v1.27.0` tag was created; check the Releases page to see whether the artifacts have been published). Full matrix: [COMPATIBILITY](policies/COMPATIBILITY.md).

`install-hub.*` only installs the Hub; the dashboard goes through Docker (section 1.3) or `superlink-admin setup` (1.6), which creates its mTLS certificates. For production put the Hub behind an HTTPS reverse proxy (the Hub rejects a non-https `HUB_PUBLIC_URL` outside loopback).

### 1.5b Guided install: `superlink install` (no .env, no flags)

The easiest path for both roles. It asks, in the terminal, for only what it cannot decide for itself, explains each question, and generates everything that can be random:

```bash
npm i -g @openclaw/superlink      # or the release .tgz
superlink install                 # asks: Admin or Peer?
```

- **Admin:** asks for an optional public https URL, then a dashboard password. Press Enter and a strong random one is generated (20 characters, no look-alike characters); or type your own (12+ characters, hidden, typed twice). Then it runs the full setup: private PostgreSQL, Hub, dashboard, keys and PKI, services. A generated password is shown once on a terminal; when output is not a terminal it goes to a 0600 file (`dashboard-password.txt`) and only the path is printed. Any other flag (`--dir`, `--bin-dir`, `--no-service`, ...) passes through to `superlink-admin setup`.
- **Peer:** asks for the invite code (hidden), which local agent answers, and its address (it checks that something is listening). If the `openclaw` command works it can **generate a random A2A token and register it in OpenClaw itself** (`channels.a2a.peers.superlink.token`); otherwise you paste the agent's token (hidden). It shows the fingerprints to compare with the admin, pairs, saves the agent settings in `<config dir>/agent.env` (0600; later `superlink run` and the service read it, so there is no `.env` to edit) and starts the service. The admin approves in the dashboard.
- Flags only for the wizard: `--role admin|peer` (skip the first question), `--openclaw-cmd "<command>"` (how to call OpenClaw, e.g. `docker exec -u openclaw <ctr> openclaw`).
- The invite for a peer comes from the dashboard, or from the admin machine: `superlink-owner invite "<name>" [--hub-url https://hub.example.com]` prints an `inviteCode` (`sl1...`) next to the raw token; the code carries the Hub address the peer will use.

Honest limits: `openclaw config set` receives the generated token as a command argument, so other local users can see it for a moment. A remote peer still needs an https Hub (`SUPERLINK_ALLOW_INSECURE_HUB=1` is only for local tests).

### 1.6 One-command admin: `superlink-admin setup`

Once the plugin is installed (`npm i -g` from the release tgz), one command sets up the Hub + dashboard on this machine without Docker:

```bash
superlink-admin setup --pg-url "postgres://USER:PASS@127.0.0.1:5432/superlink" --bin-dir <folder containing superlink-hub & superlink-dashboard>
```

What it does: the owner identity is created and its public key is filled in automatically; all secrets (owner token, grant secret, signing key) are generated randomly and written to 0600 files, **never printed**; the mTLS PKI is created (`superlink-dashboard pki`) and the **CA key is discarded**; the Hub, admin listener, and dashboard bind to `127.0.0.1` only; the dashboard password is read without echo (or `SUPERLINK_DASHBOARD_PASSWORD`, or stdin); two OS services are registered (`--no-service` to skip; options `--hub-port/--admin-port/--dash-port`). It refuses to run as root and refuses if the machine is already a peer.

**Database:** without `--pg-url`, `setup` creates a private PostgreSQL in `<dir>/pgdata` (127.0.0.1 only, `scram-sha-256`, a random password that exists only in `hub.env`, port `--pg-port`, default 55432) and registers it as a service together with the Hub. This requires a PostgreSQL 14+ server to be installed on the machine (`initdb`, `postgres`, `psql`); `setup` does not install PostgreSQL itself. With `--pg-url` you use an existing database.

**Same command through the single entry point:** `superlink setup admin [...]` runs exactly this. With no source flag it downloads the release that matches the installed package version (`v<version>`), verified against `SHA256SUMS`, so the Hub, dashboard and plugin are never different versions. If that release does not exist yet, it says so and asks for `--bin-dir` or `--source-dir`.

**The plugin on this machine becomes the owner by itself.** `setup` writes `owner-link.json` (Hub URL, the *path* of the owner token file, and the owner key folder; never the token) into the admin folder. When the OpenClaw plugin loads with no role configured, it reads that file and acts as owner of this Hub: no `SUPERLINK_HUB_URL` / `SUPERLINK_OWNER_BEARER` to copy. Restart the OpenClaw gateway once after `setup`. Explicit settings always win, and a machine that is a peer is never switched. For an admin folder other than `~/.superlink-admin`, start OpenClaw with `SUPERLINK_ADMIN_DIR=<folder>`. The token can also be supplied as `SUPERLINK_OWNER_BEARER_FILE=<0600 file>`.

Binary source (pick one; the default is the matching release): `--bin-dir <folder>`; `--release-tag vX.Y.Z` (downloads the GitHub release and **verifies `SHA256SUMS`**, no Go needed); `--ref <tag|commit> [--source-sha256 HASH]` (downloads the source and runs `go build`, needs Go 1.26+; a 40-hex commit is the only option that cannot change); or `--source-dir <checkout>` to build from source you modified yourself. `--repo` changes the repository.

Not yet available: a first-run browser wizard. On Windows autostart uses the `HKCU` Run key (it runs at user login, not at boot). 1.28 security note: the Hub listens on `127.0.0.1` by default, the admin listener requires mTLS, and an https dashboard requires a client certificate; see [upgrading.md](upgrading.md).

## 2. Plugin / peer connector on the agent machine

SuperLink is **not tied to one agent**. The Hub only talks to a *peer connector* (the `superlink-peer` process), and that connector
forwards questions to the local agent through a single interface: a **local A2A endpoint**. The `openclaw-superlink` plugin (the `.tgz` package)
contains that connector, plus an in-process integration specific to OpenClaw.

### 2.0 Pick a path for your agent

| Agent on that machine | Role | How | Status |
|---|---|---|---|
| **OpenClaw** | peer and owner | the plugin is loaded in the gateway (§2.4a); `superlink_*` tools are available in the agent | main path, tested E2E |
| **Hermes** | peer | the `superlink-peer run` connector as a sidecar process, `SUPERLINK_RUNTIME=hermes` (§2.4b) | used in production |
| **Any other agent with an A2A endpoint** (JSON-RPC `SendMessage`/`GetTask` at `<url>/a2a/v1`, Bearer auth) | peer | generic sidecar connector (§2.4e) | the mechanism exists; **not tested with agents other than the two above** |
| **Claude Code, Codex** | skill/agent inventory | `superlink-inventory` publishes agents and skills to the Hub and applies skill commands from the dashboard (§2.4f). Answering owner questions is **not** supported: this repo ships no A2A endpoint for either | partial |
| **Any agent that can run a shell** | asker (owner) | the CLI `superlink-owner ask <peerId> <question>` (§2.4g); no plugin needed | available |

Docker is just one way to run it; every path has a no-Docker equivalent (§2.4c, §2.4d). All commands: [commands.md](commands.md).
For an AI agent asked to do the installation: [ai-agent-install.md](ai-agent-install.md).

### 2.0b How the connector works (applies to every agent)
```
Hub  <--WSS (outbound from the peer)-->  superlink-peer  --local HTTP, Bearer-->  agent (SUPERLINK_A2A_URL)
```
The peer only makes an **outbound** connection to the Hub; the agent only needs to listen on localhost. What the agent needs: a local A2A endpoint and its bearer
(`SUPERLINK_A2A_URL`, `SUPERLINK_A2A_BEARER`).

**Since 1.28.3 you do not set these by hand for OpenClaw or Hermes.** The Hub address is already inside the invite code. When `join <CODE>` finishes it looks for the agent on the same machine (OpenClaw on `127.0.0.1:18789`, Hermes on `127.0.0.1:9900`), and:
- **OpenClaw**: creates a random token, registers it with `openclaw config set channels.a2a.enabled true` and `channels.a2a.peers.superlink.token`, and saves the URL and token in `agent.env` (mode 0600) in the peer folder. The token is never printed.
- **Hermes**: takes its own `A2A_BEARER_TOKEN` from the environment, and saves the URL and token the same way.
- **Any other agent with A2A**: give its address once, `--a2a-url <url>`, and its bearer in `SUPERLINK_A2A_BEARER`.

The running Gateway re-reads `agent.env` on its next check (about 5 seconds), so no restart is needed. If the agent is not found, `join` still pairs and says exactly what is missing. For a peer that is already paired, run `superlink link` (or `openclaw superlink link`) instead; it needs no new invite code.

The plugin is not yet published to a registry, so it is installed from a `.tgz` file.

### 2.1 Build the package (once per version)
```sh
cd packages/openclaw-superlink
# bump "version" in package.json if an old image/seed must be overwritten
npm ci
npm run build
npm pack            # -> openclaw-superlink-<version>.tgz
```

### 2.2 Create an invite
In the dashboard, create an invite and enter/check the **public Hub URL** the peer will use. The dashboard shows one `sl1` code containing the Hub URL + the invite token (secret, single-use, with a lifetime, `HUB_INVITE_TTL`) and a copy-ready command; share the code only over a secure channel and do not keep it in public tickets/chat.

### 2.3 Peer environment variables
New names use the `SUPERLINK_` prefix. The old `OPENCLAW_SUPERLINK_*` names are still read as a fallback, but use the new names for new installs.

| Variable | Purpose |
|---|---|
| `SUPERLINK_PEER_HUB_URL` | Hub URL (https; http only for local dev) |
| `SUPERLINK_PEER_CONFIG_DIR` | peer identity folder (keys, state) |
| `SUPERLINK_A2A_URL` | the A2A endpoint of the agent on that machine |
| `SUPERLINK_A2A_BEARER` | the agent's A2A bearer (secret) |
| `SUPERLINK_RUNTIME` | `hermes` for Hermes |
| `SUPERLINK_SKILLS_DIR`, `SUPERLINK_CONFIG_FILE` | agent skill and config locations (Hermes) |
| `SUPERLINK_SKILL_WRITE`, `SUPERLINK_AGENT_ADMIN` | allow the dashboard to manage skills / agents; normally set with `superlink manage on` (asked once at `join`) |

Full example: `ops/peer/superlink-peer.env.example`.

> `SUPERLINK_HUB_URL` and `SUPERLINK_CONFIG_DIR` (without `PEER`) are used on the **owner** side. Do not use them for a peer.

### 2.4a Peer on OpenClaw
```sh
# copy the tgz into the container, then:
docker cp openclaw-superlink-<version>.tgz <container>:/tmp/superlink.tgz
MSYS_NO_PATHCONV=1 docker exec -u openclaw <container> openclaw plugins install /tmp/superlink.tgz \
  --force --accept-capabilities --acknowledge-install-policy-warning
# restart the gateway so the plugin loads, then join:
docker exec -u openclaw <container> openclaw superlink join <CODE>
```
That is the whole setup: `join` links the OpenClaw in the same container by itself (see §2.0b). If your OpenClaw runs under another user, use `-u` for that user (the official image: `-u node`), because the token must be written into the config of the user that runs the gateway. If the `openclaw` command has another name, set `SUPERLINK_OPENCLAW_CMD`.

Always use `-u openclaw` (running as root breaks config permissions). If the container is built from a Dockerfile that copies the tgz into the image, replace the tgz in the image source, bump `version`, `docker compose build`, then `up -d --force-recreate`, because `docker cp` alone is overwritten when the container is recreated.

### 2.4b Peer on Hermes (Docker)
```sh
cd <hermes data folder>/superlink-peer
npm install --omit=dev /path/openclaw-superlink-<version>.tgz   # if the folder is owned by root, run as root
```
Run the peer through a script (for example `deploy/hermes` + `start-peer.sh`) that `export`s the variables from 2.3 and then `exec node node_modules/@openclaw/superlink/dist/peer/cli.js run --a2a-url http://127.0.0.1:9900`. Register it as an s6 service so it comes back when the container restarts.

### 2.4c Peer on a plain Linux server
```sh
sudo ops/peer/install-peer.sh /path/openclaw-superlink-<version>.tgz
sudo editor /etc/superlink-peer/superlink-peer.env
sudo -u superlink env $(grep -v '^#' /etc/superlink-peer/superlink-peer.env | xargs) \
  node /opt/superlink-peer/node_modules/@openclaw/superlink/dist/peer/cli.js join <CODE>   # sl1 code from the dashboard
sudo systemctl enable --now superlink-peer
```

### 2.4d Peer without Docker: one command (Windows/Linux/macOS)
Installs the package, runs `join`, and registers an OS service (HKCU Run key on Windows / systemd --user / launchd) in one go. Requires Node.js >= 22. The local agent's A2A bearer is read from an environment variable, not an argument, so it does not enter shell history.

Windows:
```powershell
$env:SUPERLINK_A2A_BEARER = '<bearer>'
.\ops\install\install-peer.ps1 -Token <invite> -Hub https://hub.example.com -A2aUrl http://127.0.0.1:18789
```
Linux/macOS (no root, npm prefix in `~/.superlink/npm`):
```sh
export SUPERLINK_A2A_BEARER='<bearer>'
./ops/install/install-peer.sh --token <invite> --hub https://hub.example.com --a2a-url http://127.0.0.1:18789
```
With the package already installed, the same thing is one command: `superlink join <sl1-code> --a2a-url http://127.0.0.1:18789` (with `SUPERLINK_A2A_BEARER` set). It pairs, then installs and starts the OS service. Without the agent's A2A URL and bearer it pairs only and tells you what is missing, instead of installing a service that cannot answer. `superlink status`, `leave` and `service ...` are the same peer commands.

Add `-Package`/`--package <file.tgz|https-url>` to use a specific package (default: the latest GitHub release, verified with `SHA256SUMS`). After that, ask the owner to approve the pairing in the dashboard. If you run the peer CLI manually, `superlink-peer join <CODE>` accepts the dashboard code; the old option `join --token <TOKEN> --hub <HUB_URL>` is still supported. After pairing, set the local A2A URL and `SUPERLINK_A2A_BEARER` if they are not yet available. Test status: the scripts pass a syntax check; they have not been run end to end (that needs a Hub, an invite, and a real agent).

### 2.4e Peer for another agent with an A2A endpoint (generic)
Without OpenClaw and without Docker: install the package, `join`, then run the connector next to your agent.
```sh
npm install --omit=dev --prefix ~/.superlink/npm /path/openclaw-superlink-<version>.tgz
export SUPERLINK_PEER_HUB_URL=https://hub.example.com
export SUPERLINK_A2A_URL=http://127.0.0.1:<agent-port>
export SUPERLINK_A2A_BEARER='<agent bearer, do not print>'
superlink-peer join <CODE>
superlink-peer run          # or: superlink-peer service install --start
```
The same approach is used in one command by `ops/install/install-peer.*` (§2.4d). Your agent must answer `SendMessage` and then `GetTask`
at `<SUPERLINK_A2A_URL>/a2a/v1`. Set `SUPERLINK_RUNTIME` only if your agent is one of the known runtimes (`openclaw`, `hermes`, `claude`, `codex`).

### 2.4f Claude Code and Codex: skill/agent inventory
```sh
export SUPERLINK_HUB_URL=https://hub.example.com
export SUPERLINK_OWNER_BEARER='<owner bearer>'
superlink-inventory            # one run
superlink-inventory --watch    # repeat every 10 minutes and apply skill commands from the dashboard
```
This publishes the agents and skills on that machine so they appear in the dashboard. It does not make Claude Code/Codex answer peer questions.

### 2.4g Any agent as an asker (owner)
```sh
export SUPERLINK_HUB_URL=https://hub.example.com
export SUPERLINK_OWNER_BEARER='<owner bearer>'
superlink-owner peers
superlink-owner ask <peerId> "<question>"
```
The output is JSON, so it is easy to use from an agent with shell access. In OpenClaw, the `superlink_ask` tool does the same thing directly.

### 2.5 Approve in the dashboard
A peer that has just run `join` has a waiting status. The admin approves it in the dashboard (Pairing), then sets which agents may be exposed and their bindings.

### 2.6 Local peer console

The Go binary `superlink-peerconsole` (in the release archive, and built along with the source) opens a page at `http://localhost:8099` **only from that peer machine itself**. The access code is shown once in the terminal that runs it. It contains: pairing status, two switches for dangerous capabilities (allow skill changes, allow agent administration), and the local audit log (message content is not recorded). The switches are stored in `local-policy.json` in the peer config folder and read by the peer at start: a `false` value always wins over env and over the Hub; a remote admin cannot change them. Changes take effect after the peer restarts. Breaking a pairing still goes through `superlink-peer leave` (not yet tested from the console). Full console configuration: [configuration](configuration.md#peer-console-superlink-peerconsole).

## 3. Verification
- `GET /readyz` on the Hub returns 200.
- Peer: the log shows `connected`. On OpenClaw: `openclaw superlink status`.
- The peer appears online in the dashboard.
- Send one test task and make sure the answer comes back.

## 3a. Upgrade and rollback

See [upgrading.md](upgrading.md) (back up the database first; Hub before peers) and the [rollback runbook](../deploy/runbooks/rollback.md).

## 4. Security (summary)
- Never commit `.env`, `sign.key`, `*.pem`, invite tokens, or bearers.
- The Hub admin port (9443) must not be exposed to the internet.
- Only install the plugin on trusted machines: the plugin requests capabilities that must be approved.
- Revoke access through the [revoke runbook](../deploy/runbooks/revoke.md).
- The Hub is loopback-only by default; for peer access from outside put it behind an HTTPS reverse proxy.
- Reporting vulnerabilities: [SECURITY.md](../SECURITY.md).
