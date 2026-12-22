# Changelog

All notable changes to this project are recorded in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/). The full rules are in
[docs/policies/RELEASE_POLICY.md](docs/policies/RELEASE_POLICY.md).

One version number applies to the whole product (Hub, dashboard, peer console, plugin). The source of truth
is the [`VERSION`](VERSION) file; `scripts/check-version.sh` makes sure every other place matches.

## [Unreleased]

## [1.28.4] - 2026-12-22

### Fixed
- A freshly joined peer did not show its agent in the dashboard for up to ten minutes. The first agent report is made while
  the owner has not yet approved the pairing, the Hub answered 401, and the next try was only at the regular ten-minute
  report. It now retries after 10 seconds, doubling up to 2 minutes, until the Hub accepts the report.
- The OpenClaw plugin now finds `openclaw.json` by itself (`OPENCLAW_CONFIG_PATH`, else `OPENCLAW_STATE_DIR` or
  `~/.openclaw`), so the extra agents defined there are reported without setting `SUPERLINK_CONFIG_FILE` by hand.

### Added
- The dashboard Configuration page answered "The target machine has not answered" on a freshly joined peer, because the
  skills folder was not set and nothing told the machine's owner. Now, for OpenClaw and Hermes, the settings file and the
  skills folder are found by themselves (`~/.openclaw` or `OPENCLAW_STATE_DIR`; `~/.hermes` or `HERMES_HOME`), so the
  dashboard can **read** them straight away.
- **The owner of the machine is asked once at `join`** whether the dashboard admin may also **change** this machine's agent
  settings and skills (`[y/N]`, default no). Nothing is decided for them: with no terminal (a script, a container
  supervisor) no answer is taken and management stays off, with a line telling how to turn it on.
- `superlink manage [on|off|status] [--agents]` (`openclaw superlink manage …` inside OpenClaw) changes that choice at any
  time. It is written to the machine's own `local-policy.json`, recorded in `audit.log`, and takes effect in the running
  peer within seconds, without a restart. It works the same for every agent runtime (OpenClaw, Hermes, Claude, Codex).

## [1.28.3] - 2026-12-22

### Changed
- `join <KODE>` now makes the peer work on its own. The Hub address already comes from the invite code; after pairing, `join`
  finds the AI agent on the same machine (OpenClaw on port 18789, Hermes on 9900), creates and registers the OpenClaw A2A
  token (or takes Hermes' `A2A_BEARER_TOKEN`), and saves the URL and token privately in `agent.env`. Before, a peer in a
  container stayed offline ("SUPERLINK_A2A_URL is not set") until the operator edited the environment by hand.
- The OpenClaw plugin reads `agent.env` while it runs, so a join done from another process takes effect within seconds, with
  no gateway restart.
- `superlink join` installs the OS service only after the join has found the agent, instead of deciding before.
- New `link` command (`superlink link`, `superlink-peer link`, `openclaw superlink link`) links an already paired peer to its
  local agent, with no new invite code.
- Any other A2A agent: pass `--a2a-url` once and set `SUPERLINK_A2A_BEARER`; the peer saves them and reconnects after restarts.

### Fixed
- The Hermes s6 service script is now always checked out with LF line endings (`.gitattributes`); with CRLF its first line
  was unreadable inside the container and the peer never started (exit 127).

## [1.28.2] - 2026-12-22

### Fixed
- The last step of the release workflow, `gh release create`, failed with "not a git repository" because that job has no
  checkout. It now gets the repository from `GH_REPO`. The tags v1.28.0 and v1.28.1 produced no GitHub Release; this is the
  first version that publishes one.

## [1.28.1] - 2026-12-21

### Fixed
- The release workflow could not check that a tag is on `main`: `git fetch` got a Bearer header, which GitHub refuses
  over https. It now sends Basic authentication (`x-access-token`), so the v1.28.0 tag produced no release; this version is
  the first one built from the fixed workflow.
- The link check failed in CI because `docs/framework/SRMF.md` pointed to a notes file that was removed. The link is gone.

## [1.28.0] - 2026-12-21

This version includes security tightening (see the policy note in RELEASE_POLICY, section "Security tightening").

### Changed
- **The dashboard has a single account, the admin.** User registration and the viewer, operator and admin roles are
  removed from the UI and the BFF, because the Hub has no such roles. `POST /api/users*` and
  `GET /api/users` are gone; `POST /api/me/password` stays. An older `users.json` that lists other accounts is
  still read, but only the account named by `DASH_ADMIN_USER` can sign in, and a warning is logged for each of the others.

### Added
- **Peer links**: the admin decides which peers may talk to each other (an OpenClaw peer and a Hermes peer, for
  example) in the dashboard under Operations > Links. A link has a direction: the first peer may start, the second
  may start, or both. A peer asks through the Hub (`superlink links`, `superlink ask <peerId> "question"`,
  `superlink answer <conversationId>`), the Hub checks the link on every message and audits it (`link.set`,
  `link.remove`, `link.ask` with allow or deny), and the receiving peer's plugin needs no change: the question
  arrives as an ordinary one, prefixed `[From peer NAME]`, with the name sanitized so it cannot be forged. A link
  carries only the question and the answer: it grants no way to change the other peer's settings or skills, which
  stay admin-only. Removing or downgrading a link also cuts off follow-ups and reads of its older conversations.
  Hub: migration `0028_peer_links.sql`, owner routes `GET` and `POST /v1/links`, `POST /v1/links/{id}/remove`
  (signed writes `link.set` bound to the pair and `link.remove`), peer routes under `/v1/peer/links`; dashboard:
  `GET /api/hub/links`, `POST /api/hub/links`, `POST /api/hub/links/{id}/remove`. The E2E has a new stage 9 with a
  second peer. A link can also name the agents that may talk (an agent of one peer to an agent or Hermes profile of
  the other): rules `{peer, from, to}` in the link policy (`*` matches any agent; no rules keeps the whole peer
  open), set under Agents and limits on the link or on the map, and checked by the Hub on every message of a
  conversation, so removing a rule stops open ones. The asker uses `superlink ask <peerId> "q" --as <my agent>
  --agent <their agent>`; `superlink links` lists the allowed pairs; the question carries `[From peer NAME, agent
  A, for agent B]` and the payload a `toAgent` field. The receiving peer answers with that agent or refuses
  (never with the default agent): a Hermes profile when the gateway serves it, OpenClaw its default agent `main`
  only, Claude Code and Codex their own card agent only. The asking agent's name is reported by the peer, so a
  compromised peer machine could claim another. Hub: migration `0030_link_agents.sql`. Links also carry files and clarification questions: `superlink ask ... --attach FILE` (repeatable,
  up to 5 files; on the first question a file travels inside the message, up to 64 KiB each, larger files are
  stored on the conversation and sent with a follow-up, up to the Hub's attachment limit), files in an answer are
  checked against their digest and saved under the peer's inbox folder, and when the other agent needs more
  information `superlink ask` ends with exit code 4 and `superlink clarify <conversationId> "answer"` replies.
  Hub: `POST /v1/peer/links/conversations/{id}/clarify`, `.../attachments` (upload) and `.../attachments/{attId}`
  (download of the other agent's answer files only). Limits: one unanswered question per conversation at a time,
  the receiving peer answers with its default agent, and per-link limits arrive with the governance work.
- **AI governance** in the dashboard (System > Governance, Operations > Links, Activity > Audit). The admin can:
  set **limits per link** (messages per hour, question size, file size, allowed file types, and opening hours with a
  time zone and days; a peer that goes over a limit is refused and the refusal is audited as `link.ask` / `link.attach`
  with decision `deny` and the reason, which the `superlink` CLI shows); keep a list of **approved skills and models**
  (an agent outside the list is flagged under Governance > Drift; nothing is blocked); set **retention**
  (audit records are deleted and the text of finished conversations is replaced by a marker after N days, 7 to 3650;
  conversations themselves are kept, and every purge leaves an audit line); **mask** emails, phone numbers and long
  tokens in the audit log and its exports; and **search and export** the audit log (by action, actor, target,
  decision and time, as CSV or JSON, up to 5000 records per export). Writes are signed like every other dashboard
  write (`link.policy` bound to the link, `governance.set`). The plugin now reports each OpenClaw agent's model
  (from `agents.list[].model` or `agents.defaults.model`) so model drift can be seen; skill drift works for every
  runtime. Hub: migration `0029_governance.sql`, routes `POST /v1/links/{id}/policy`, `GET` and `POST /v1/governance`,
  `GET /v1/governance/drift`, audit filters `decision` and `target`; the retention sweep runs at start and then every
  hour. The hourly message count is kept in memory, so a Hub restart gives a link a fresh hour. The E2E has a new
  stage 10 on real PostgreSQL.
- **Failure notifications** in the dashboard (bell in the header and Summary > Notifications). Each plugin now checks its
  own agent every 3 minutes and reports what is broken: an OpenClaw channel that is down or not linked (WhatsApp and so
  on), a model login that is expired or about to expire, a degraded gateway, and for Hermes a stopped gateway. An issue
  is reported only after it is seen twice in a row, shows once per problem (not once per check), turns "resolved" when it
  disappears, and an operator can mark it as seen (a signed write, audited as `health.ack`). The report carries only a
  provider or channel name, a status and a short message; account e-mails and phone numbers are masked and profile
  labels are never read. Hub: migration `0027_health_issues.sql`, `POST /v1/peer/health` (peer-signed),
  `POST` and `GET /v1/health`, `POST /v1/health/{id}/ack`; dashboard: `GET /api/hub/health`,
  `POST /api/hub/health/{id}/ack`. The E2E in `deploy/e2e-install/` has a new stage 8 for it. Limits: OpenClaw gets full
  structured checks, Hermes only a gateway check; the `openclaw` or `hermes` command must be on the plugin's PATH.
- Install skills by **uploading** a folder or a `.zip` / `.tgz` / `.tar` file in the dashboard (Skills > Install > "Upload a
  folder or file"). A folder or archive with many skills is listed and the admin ticks which to install, exactly like a
  repository link. The dashboard checks and repacks the upload (path traversal, absolute and drive paths, symlinks and
  links are dropped, `.git` / `node_modules` left out, zip/tar bombs and password-protected zips refused; 64 MB, 4000
  files), the Hub keeps it for 30 minutes (migration `0026_skill_packages.sql`, swept automatically), and the target
  machine downloads it from the Hub with its own signature and checks its SHA-256. `.rar` is refused with a hint to save
  it as `.zip`. New Hub routes: `POST /v1/skill-packages`, `GET /v1/skill-packages/{id}` (owner),
  `GET /v1/peer/skill-packages/{id}` (peer); a skill command source may now be `pkg:<id>[#path=<folder>]`. The E2E in
  `deploy/e2e-install/` has a new stage for it.
- `superlink install`: a guided, in-terminal installer for both roles. It asks only what it cannot decide, hides
  secrets while typing, and generates what can be random: the dashboard password and the A2A token (registered in
  OpenClaw through `openclaw config set` when that command works). The peer keeps its agent settings in a 0600
  `agent.env`, so no `.env` has to be written or edited. A generated password is shown once on a terminal, otherwise
  written to a 0600 file. `--role` and `--openclaw-cmd` are wizard-only flags; the rest pass to `setup`.
- `superlink-owner invite` now also prints `inviteCode` (`sl1...`), the code `superlink install` asks for, and takes
  `--hub-url`. Before, only the dashboard could build that code.
- `deploy/e2e-install/`: a Docker end-to-end test of the guided installer (admin setup with a private PostgreSQL, Hub and
  dashboard, invite, peer install with a generated token, approval, peer active, agent called with the generated bearer).
- `superlink`: one command for both roles. `superlink setup admin [...]` and `superlink join <sl1-code>`
  (pairs, then installs and starts the OS service when the local agent's A2A URL and bearer are set; otherwise
  it pairs only and says what is missing). `status`, `leave`, `run` and `service` pass through to the peer CLI.
- `superlink-admin setup` with no source flag now downloads the release matching the package version
  (`v<version>`, verified with `SHA256SUMS`) instead of requiring `--bin-dir`/`--release-tag`/`--ref`.
- The plugin on the admin machine becomes the owner automatically: `setup` writes `owner-link.json` (Hub URL,
  the path of the owner token file, owner key folder; never the token) and the plugin reads it when no role is
  configured. Explicit settings win; a peer is never switched. New `SUPERLINK_OWNER_BEARER_FILE` and
  `SUPERLINK_ADMIN_DIR`.
- `LICENSE`, the admin installation guide, and the CI and Release workflows (GitHub Actions).
- One-command native installers for the Hub and peer (`ops/install/`).
- `superlink-admin setup`: one command to set up the Hub + dashboard without Docker (random secrets,
  mTLS PKI, dashboard signing key, OS services). Binary sources: `--bin-dir`, `--release-tag`
  (verified with `SHA256SUMS`), `--ref`, or `--source-dir`.
- Automatic private PostgreSQL in `setup` when `--pg-url` is not given (127.0.0.1 only, `scram-sha-256`,
  random password). It is cleaned up automatically if `setup` fails part-way.
- `superlink-peerconsole` (Go): a local console on the peer machine for pairing status, switches for dangerous
  capabilities (`SKILL_WRITE`, `AGENT_ADMIN`), and the local audit. The switches can only be changed from that machine.
- Plugin: `local-policy.json` and `audit.log` in the peer config folder; a `false` value always wins
  over env and over the Hub.
- Dashboard: the `pki <dir>` subcommand (CA, server certificate, client certificate; the CA key is not kept) and
  `DASH_HUB_TOKEN_FILE`.
- The SRMF release framework: `VERSION`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `SUPPORT.md`,
  policies in `docs/policies/`, issue/PR templates, `scripts/check-version.sh`, and a reusable template in
  `templates/srmf/`.
- Documentation: `docs/commands.md` (command and tool reference) and `docs/ai-agent-install.md`
  (installation by an AI agent, for any agent).
- **Peer links on the map.** Links between peers are now drawn on the map as dashed purple lines between the peer nodes
  (arrowhead towards the peer that may be asked, both ends when either may start; greyed and marked "offline" when a
  peer is away). Each peer shows how many peers it is linked to. Drag from the small purple dot on a peer's left edge to
  another peer to create a link, or click a line to change who may start or remove it. It uses the same signed Hub call as
  Operations → Links; viewers can see and click a line but not change it.

### Changed
- **The peer's autostart now brings a stopped peer back on every OS.** On Windows a peer that ended with a console exit
  code (after sleep or a logoff, 0xC000013A) was not counted as a failure, so the task never restarted it. The task now
  also repeats every 5 minutes (a no-op while the peer runs) and starts at once when the PC wakes from sleep; a
  measured test restarted a stopped peer in 20 seconds. systemd units no longer have a start limit (`StartLimitIntervalSec=0`),
  so a flapping peer is never given up on. An older install is updated in place (the definition only; settings and the
  running peer are not touched) the next time the Hub's autostart switch is read, or with `service install`.
- **The map and peer lists now show a peer that is not running.** The Hub kept a peer "active" until it was revoked, even
  after its connection was gone, so a dead peer looked healthy and every read from its machine waited for a command nobody
  collected. Peer answers now carry `online` (true or false, from the Hub's live connections; absent when the Hub cannot
  tell). The dashboard shows an active but disconnected peer as `offline` on the map (cut edge), in the peer list and
  filter, and in the Overview count; an offline peer can still be chosen when linking peers. The Configuration and Tools & plugin panels say "This peer is offline" at once.
  The stored status is not changed. "Last seen" is still the enrolment time, not the last disconnect.
- **The agents' own CLIs start faster.** Every call to an agent CLI now gets a private bytecode cache (Python agents such as Hermes) and compile cache (Node agents, version 22.1 and later) in the temporary directory, and an image's `PYTHONDONTWRITEBYTECODE=1` no longer forces a full recompile on every start. On a Hermes container `hermes plugins list` went from 4-13 s to 2.5 s and `mcp list` from about 11 s to 1.7 s. A `PYTHONPYCACHEPREFIX` or `NODE_COMPILE_CACHE` you set yourself is kept. The folder is private to its user and checked before use. The benefit for Node agents (OpenClaw, Claude Code, Codex) is not measured yet.
- **Hub:** `HUB_BIND_ADDR` now defaults to `127.0.0.1:8080` (previously all interfaces). Deployments that
  need to accept outside connections must set it explicitly (compose already does).
- **Hub:** an admin listener with TLS now **requires mTLS**: `HUB_ADMIN_TLS_CLIENT_CA_FILE` must be set.
- **Dashboard:** an https `DASH_HUB_URL` now requires `DASH_HUB_CLIENT_CERT_FILE` and
  `DASH_HUB_CLIENT_KEY_FILE`.
- The `dashboard hashpw` command no longer echoes the typed password in the terminal.
- Documentation reorganised: `INSTALL.md` became `docs/installation.md`; design documents moved to `docs/design/`.
  The documentation is now in English; the original design documents under `docs/design/` stay in Indonesian.
- `tests/e2e/dist/` is no longer committed (build output; regenerated by `npm run build`).

### Changed
- The Hermes "Tools & plugin" panel reads faster: the list is read in two parts (`ext-get` list `scope: "core"` /
  `"tool"` / `"targets"`); the part of the tab the user is on is asked first and the other follows in the background,
  so the next tab is ready when it is opened. The machine keeps a read for 2 minutes instead of 15
  seconds, and Reload always asks the machine again. The "delete profile" form reads only the profile list (no CLI start).
- The Configuration panel reads the tab the user opened first and the others in the background: on "Full file" the file
  comes first, then the form and the lists; on any other tab the form and the lists come first, then the file.
- The dashboard now logs an API call that failed (status 400 and up) or that the browser abandoned
  (`dashboard request failed`: method, path without the query, status, time, Host header; never a body, cookie or token).
  A browser "Failed to fetch" with no such line means the request never reached the dashboard.
- An agent card that is not tied to a peer now says so when nothing answers, instead of blaming skill management.

### Fixed
- **A peer can no longer make the Hub log a download it was not allowed.** Fetching a file through a peer link now checks that the
  file belongs to the caller's own conversation and was attached to an answer *before* the file is opened. Before, a refused request
  (another conversation's file, or one the peer itself sent) was still opened and recorded as `attachment.downloaded` in the audit
  log before the 404.
- A command no longer stays "claimed" for ever when a CLI it runs is stopped by its time limit while a helper it started (a plugin installer stuck on disk) still holds the output. The call now ends with the limit (the helper is killed after a short grace), so the dashboard shows the failure instead of loading without end, and the next commands are not held behind it.
- **The peer no longer refuses to start after a container restart.** The pid file `peer.run.pid` can survive on the volume and name a process number that now belongs to another process (for example the container supervisor); the peer took that for a running peer, printed `peer is already running` every second and never connected, so dashboard reads such as Tools & plugin waited until they timed out. On Linux the holder is now checked against `/proc/<pid>/cmdline` and must be a SuperLink process.
- Every bin (`superlink`, `superlink-peer`, `-owner`, `-admin`) did nothing, silently, with exit code 0, when started through the
  symlink npm creates on Linux and macOS, because the "started directly" check compared the symlink path with the real file.
  Found by the Docker end-to-end test; they now compare real paths.
- Windows: `icacls` on the config folder no longer empties the ACL of the files inside it
  (`(OI)(CI)` for directories).
- Windows: the service launcher no longer dies on the first stderr line (PowerShell 5.1).
- Windows autostart uses the `HKCU` Run key (no admin rights) because `schtasks /SC ONLOGON` is denied
  for a normal user.
- The launchd wrapper no longer corrupts values containing `$` (the password hash) because it no longer uses `source`.
- Private PostgreSQL on Linux: the unix socket is placed in the data folder (the distro default is not writable by a normal user).

### Security
- Mandatory mTLS on the admin listener and a client certificate on the dashboard (see *Changed*).
- The CA key from `dashboard pki` is never written to disk.
- `setup` refuses to run as root.
- Skill sources and MCP addresses are checked like the model catalog already was: https only, no credential in
  the address, and never localhost, `.local`/`.internal` names, private, link-local or metadata addresses
  (including IPv4 wrapped in IPv6 and numeric spellings). Skill downloads follow redirects one hop at a time and
  re-check each hop, and a public name that resolves to a private address is refused. A machine that really uses
  an internal skill or MCP server sets `SUPERLINK_ALLOW_PRIVATE_SOURCES=1`. `http` skill sources are no longer
  accepted. A name that resolves to a public address at check time can still be rebound before the connection;
  this narrows that window, it does not close it.
- `superlink-admin setup --release-tag/--repo` accept only `v1.2.3`-style tags and `owner/name` repositories, so
  they cannot move the download path.
- Compose: `HUB_BINDINGS_STRICT` defaults to `true`, as the binary does (it was `false`, which let any paired
  peer reach every agent until a first binding existed). An install that relied on that sets
  `HUB_BINDINGS_STRICT=false` explicitly. Hub, dashboard and Postgres get `no-new-privileges`; the dashboard
  also drops all capabilities.
- `/metrics` on the public listener is served only when `HUB_METRICS_TOKEN` is set (with the admin listener on it
  lives there). Without a token the Hub logs a warning and does not expose it.
- The admin TLS server key can stay `0600` on the host: the Hub entrypoint (root) hands the unprivileged process
  a private `0400` copy. `admin-tls/gen-certs.sh` no longer makes it world-readable. A key made earlier keeps its
  mode until `chmod 600 deploy/admin-tls/hub/server.key` (then recreate the Hub).
- Images build on Alpine 3.23 (3.20 is out of support) and `golang:1.26.12-alpine`. CI gains a known-vulnerability
  job (`govulncheck` on the four Go modules, `npm audit` on runtime dependencies), `check-latest` on the Go
  toolchain, and Dependabot for Go, npm, Docker and workflow actions. Actions are still referenced by tag, not by
  commit hash.

## [1.27.0] - 2026-12-15

### Changed
- The plugin environment variables changed prefix from `OPENCLAW_SUPERLINK_*` to `SUPERLINK_*`. The config folder
  and the peer's Hub URL became `SUPERLINK_PEER_CONFIG_DIR` and `SUPERLINK_PEER_HUB_URL` so they do not collide with
  the owner side. The old names are still read (compatibility).
- Autostart service files keep only an allowlist of keys.

### Added
- The `kinds-acl` and `liveguard` contract vectors; a `prepack` script; the package license follows the repository `LICENSE`.

### Security
- Hardened the dashboard and skill commands (dangerous commands for admins only; the install source must be
  `https://` or `npm:`).

[Unreleased]: https://github.com/yeremiapane/Plugins-Openclaw/compare/v1.28.2...HEAD
[1.28.2]: https://github.com/yeremiapane/Plugins-Openclaw/compare/v1.28.1...v1.28.2
[1.28.1]: https://github.com/yeremiapane/Plugins-Openclaw/compare/v1.28.0...v1.28.1
[1.28.0]: https://github.com/yeremiapane/Plugins-Openclaw/compare/v1.27.0...v1.28.0
[1.27.0]: https://github.com/yeremiapane/Plugins-Openclaw/releases/tag/v1.27.0
