# Troubleshooting

Detailed operational runbooks: [deploy/runbooks/](../deploy/runbooks/). Below are symptoms that have actually occurred.

## Hub

| Symptom | Cause | Fix |
|---|---|---|
| Hub refuses to start: `admin listener requires mutual TLS` | `HUB_ADMIN_TLS_CLIENT_CA_FILE` is empty while TLS is on | set it to the client CA from `dashboard pki`, or use `superlink-admin setup` |
| `listen tcp …: address already in use` | the port is used by another process/stack (e.g. Docker) | change `HUB_BIND_ADDR`/`HUB_ADMIN_BIND_ADDR`, or `setup --hub-port/--admin-port/--dash-port` |
| Hub rejects `HUB_PUBLIC_URL` | non-https outside loopback | use an https URL (reverse proxy/edge) |
| A peer on another machine cannot reach a native Hub | `HUB_BIND_ADDR` now defaults to loopback | set `HUB_BIND_ADDR` to a reachable address and put it behind an HTTPS proxy |
| `/readyz` is not 200 | database not ready / migration failed | look for the `migrations applied` log; check `DATABASE_URL` |
| Old code still runs after `up -d` | compose reports "Running" | `docker compose up -d --force-recreate hub` |

## Dashboard

| Symptom | Fix |
|---|---|
| `startup refused: DASH_PASSWORD_HASH invalid` | in a Docker `.env` double `$` → `$$`; for env files, do not `source` them in a shell (the value contains `$`) |
| Dashboard refuses to start with an https Hub | `DASH_HUB_CLIENT_CERT_FILE`/`KEY_FILE` are required (mTLS) |
| Login 403/Origin | access it through a Host listed in `DASH_ALLOWED_HOSTS`; for remote access use an SSH tunnel |

## `superlink-admin setup`

| Symptom | Fix |
|---|---|
| `already set up (hub.env exists)` | use a different `--dir` or delete the old folder; `setup` never overwrites |
| `PostgreSQL 14+ server tools … were not found` | install the PostgreSQL server (`initdb`, `postgres`, `psql`) or pass `--pg-url` |
| `the private PostgreSQL did not start within 60s` | read `<dir>/postgres.log`; check whether `--pg-port` conflicts |
| Failure part-way through | the private database is stopped automatically; delete `<dir>/pgdata` and retry |
| `refusing to run as root` | run as a normal user |
| Windows: service does not run after login | autostart uses the `HKCU` Run key; check `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Run` and the logs in `<dir>/*.log` |

## Peer / plugin

| Symptom | Fix |
|---|---|
| OpenClaw container: config permissions broken | always `docker exec -u openclaw` (not root); in Git-Bash use `MSYS_NO_PATHCONV=1` |
| Plugin not loaded | restart the gateway after `openclaw plugins install … --accept-capabilities` |
| `docker cp`'d tgz disappears after the container is recreated | replace the tgz in the image source, bump the version, rebuild |
| Peer does not appear online | check `SUPERLINK_PEER_HUB_URL`, `openclaw superlink status` (OpenClaw), and the pairing approval in the dashboard |
| Changes in the peer console have no effect | the switches apply **after the peer restarts** |
| Windows: plugin tests fail on paths | 5 known tests depend on POSIX paths; they pass on Linux/CI |
| Notifications stay empty although a channel is down | the plugin runs `openclaw channels status --json` and `openclaw models status --json` (Hermes: `hermes status`); the command must be on the PATH of the process that runs the plugin. An issue is shown only after two checks in a row (3 to 6 minutes) |
| A model login is listed as expired but the agent still works | the dashboard shows the access-token status; OpenClaw can refresh it by itself. Log in again only if the agent stops answering |
| `superlink ask` says "the admin has not allowed that conversation" | no link joins the two peers in that direction. The admin adds or changes it in the dashboard under Operations > Links |
| `superlink ask` says the previous question is not answered yet | a link conversation handles one question at a time; wait for the answer (`superlink answer <id>`) or start a new conversation |
| `superlink ask` ends with exit code 4 and "the other agent needs more information" | the other agent asked a clarifying question. Answer it with `superlink clarify <conversationId> "your answer"` |
| `superlink ask --attach` refuses a large file on a first question | a first message carries files inline only (64 KiB each, 5 files). Start with a text question, then send the file with `--conversation <id>` |
| `superlink ask` ends with "no answer yet" | the other peer is offline or its agent is slow; the conversation stays open, read it later with `superlink answer <id>` |
| `superlink ask` says "the admin's policy for this link refused it: ..." | the admin set a limit on that link (hours, size, file type, or messages per hour). The reason after the colon says which; the admin can change it under Operations > Links > Limits |
| Governance > Drift is empty although an agent uses another model | the list for that kind is empty (not checked), or the agent's plugin is older than 1.28 and does not report its model |
| Old audit records disappeared | a retention period is set under System > Governance; each purge left a `retention.audit` or `retention.messages` audit line |
| The same read run twice in one second gets a 401 | the Hub accepts each signed request once per second; `superlink links` retries by itself, a script should wait a second |

## Gathering information for a report

The version (`VERSION`), install path, OS, and logs scrubbed of tokens/bearers/phone numbers. See [SUPPORT.md](../SUPPORT.md).
