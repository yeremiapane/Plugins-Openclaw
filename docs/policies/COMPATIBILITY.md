# Compatibility

Only what has been **tested** is listed as supported. Everything else is clearly marked.

## Components

| Component | Technology | Requirement |
|---|---|---|
| Hub | Go 1.26 | PostgreSQL 14+ |
| Dashboard (BFF + UI) | Go 1.26, React/Vite (UI embedded in the binary) | Hub admin listener with mTLS |
| Peer console | Go 1.26, no dependencies | runs on the peer machine, loopback |
| `openclaw-superlink` plugin | TypeScript, Node.js >= 22 | OpenClaw or Hermes |

## AI agent / runtime

| Runtime | Status | Notes |
|---|---|---|
| OpenClaw (official container) | **tested** end to end | native A2A on internal port 18789; install the plugin as the `openclaw` user |
| Hermes (Docker) | **tested** | `SUPERLINK_RUNTIME=hermes`; the peer is run by a script / s6 service |
| Plain Linux server (no bundled agent) | partly tested | see [installation 2.4c](../installation.md) |
| Other agents with an A2A endpoint | mechanism exists, **not tested** | see [installation 2.4e](../installation.md) |
| Claude Code, Codex | inventory only | cannot answer peer questions |

## Operating systems

| OS | Hub/dashboard | Peer/plugin | Notes |
|---|---|---|---|
| Linux (Debian, container) | **tested**: full `setup` + Hub + dashboard | plugin tests pass | systemd has not been run for real |
| Windows 11 | **tested**: `setup`, Hub, dashboard | tested | autostart (`HKCU` Run key) not tested; 5 plugin tests fail because of paths |
| macOS | **not tested** | **not tested** | launchd files are generated but not run |

## Version matrix (filled in each release)

| Hub | Compatible peers | Latest DB migration |
|---|---|---|
| 1.27.0 | 1.27.x | 0025 |
| 1.28.x | 1.27.x and 1.28.x (expected; verify before release) | 0030 |

Rule: a new Hub serves peers within the same MAJOR ([API_VERSIONING](API_VERSIONING.md)).
