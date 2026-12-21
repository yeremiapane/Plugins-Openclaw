# Architecture

A summary. The full design and the reasoning behind decisions are in [docs/design/](design/README.md).

```
peer agent (OpenClaw / Hermes)  --WSS (outbound)-->  Hub (Go)  <--mTLS 1.3--  Dashboard (Go + UI)
   openclaw-superlink plugin                           |
   local console (127.0.0.1)                       PostgreSQL
```

| Component | Location | Role |
|---|---|---|
| Hub | `apps/hub` | control plane: two-party enrollment, conversation relay, fail-closed authorization, audit, quotas, durability |
| Dashboard | `apps/dashboard` | Go BFF + React UI; reads through the Hub admin listener (mTLS), writes with a separate signature |
| Peer console | `apps/peerconsole` | loopback page on the peer machine: pairing, switches for dangerous capabilities, local audit |
| Protocol | `packages/protocol` | envelope v1 JSON schema and shared Go types |
| Plugin | `packages/openclaw-superlink` | peer connection to the Hub, pairing, A2A adapter, `superlink-peer`/`-owner`/`-admin` CLIs |
| Deploy/Ops | `deploy/`, `ops/` | compose, runbooks, native installers, report skills and cron |
| Tests | `tests/` | contract vectors (`contract`) and black-box E2E (`e2e`) |

## Principles

1. **A single owner initiates**; a peer only answers or asks for clarification within an active turn.
2. **Two-party pairing** with a verified fingerprint before a peer becomes active.
3. **Peers are outbound-only**: no public IP or inbound port is needed on the peer machine.
4. **Fail-closed & durable**: all authorization and delivery state live in PostgreSQL; the Hub does not run an AI model.
5. **Dangerous capabilities are decided locally**: skill write and agent admin are active only if the peer machine's owner allows them.
6. **Safe defaults**: loopback, mandatory mTLS on the admin listener, secrets in 0600 files and never printed.

## Deployment topology

| Path | How | Document |
|---|---|---|
| Docker Compose | `deploy/compose.yaml` (+ `dashboard` profile, edge/ngrok) | [installation §1](installation.md) |
| Native, one command | `superlink-admin setup` or `ops/install/install-hub.*` | [installation §1.5–1.6](installation.md) |
| Peer | `ops/install/install-peer.*` or manual plugin | [installation §2](installation.md) |
