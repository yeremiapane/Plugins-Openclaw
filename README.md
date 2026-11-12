# OpenClaw SuperLink Hub

A Go control-plane ("Hub") that lets one owner's OpenClaw ("A") ask questions of
many independent external OpenClaw peers (B, C, …) over outbound WSS. Only the
owner may initiate conversations; peers may only **answer** or request
**clarification** bound to an active owner-initiated turn. Every peer requires
mutual two-party, fingerprint-verified pairing (owner A + peer B approval)
before it becomes active. All authorization is fail-closed and durable in
PostgreSQL.

See `docs/` for the authoritative design (overview, plan/schema/protocol,
phases, goals, testing, deployment).

## Status

**Wave A (foundation) complete.** This wave delivers the module skeleton, shared
protocol/domain contracts, configuration, logging, health endpoints, and both
in-memory and PostgreSQL storage implementations behind clean repository
interfaces. Enrollment, conversation, delivery, and the HTTP/WSS API are built
in later waves against the interfaces defined here.

## Layout

```
go.work                      # workspace: apps/hub + packages/protocol
packages/protocol/           # module: github.com/openclaw/superlink/protocol
  schema/v1/envelope.schema.json
  v1/{envelope,kinds,validate}.go
apps/hub/                    # module: github.com/openclaw/superlink/hub
  cmd/superlink-hub/main.go  # config, logging, migrate, /healthz + /readyz
  internal/config/           # env-driven config (nothing hardcoded)
  internal/domain/           # models, enums, errors, ids, clock, repo interfaces
  internal/storage/inmem/    # in-memory Store (tests)
  internal/storage/postgres/ # pgx/v5 Store + migration runner
  internal/logging/          # slog + secret redaction
  internal/httpx/            # health/readiness handlers
  internal/wsstub/           # placeholder retaining the WSS dependency
  migrations/                # embedded SQL migrations
deploy/                      # compose.yaml + .env.example (ngrok exposes Hub only)
```

## Build & test

Requires Go 1.26. From the repo root (the workspace wires both modules):

```sh
make build        # go build both modules
make test         # go test both modules
make test-race    # go test -race (needs CGO + a C compiler)
make vet          # go vet both modules
make fmt          # gofmt
```

Or directly:

```sh
go work sync
cd apps/hub && go build ./... && go vet ./... && go test ./...
cd packages/protocol && go build ./... && go vet ./... && go test ./...
```

DB-backed tests are tagged `//go:build integration` and skipped unless a
database is provided:

```sh
TEST_DATABASE_URL=postgres://... go test -tags integration ./internal/storage/postgres/...
```

## Configuration

Nothing operational is hardcoded. All tunables are read from the environment
(optionally from a `.env` file; set `ENV_FILE` to override the path). Real env
vars take precedence. See `.env.example` for the full reference.

| Env var | Default | Meaning |
|---|---|---|
| `HUB_BIND_ADDR` | `0.0.0.0:8080` | HTTP listen address |
| `HUB_PUBLIC_URL` | `http://localhost:8080` | External base URL (ngrok domain); peers derive `wss://` |
| `DATABASE_URL` | _(empty)_ | PostgreSQL DSN; empty ⇒ degraded health-only mode |
| `HUB_LOG_LEVEL` | `info` | `debug`\|`info`\|`warn`\|`error` |
| `HUB_LOG_FORMAT` | `json` | `json`\|`text` |
| `HUB_INVITE_TTL` | `10m` | Invite redeem window |
| `HUB_PAIRING_TTL` | `30m` | Pending pairing lifetime |
| `HUB_CONVERSATION_IDLE_TTL` | `24h` | Idle conversation auto-close |
| `HUB_CLARIFICATION_TIMEOUT` | `1h` | Pending clarification timeout |
| `HUB_MAX_MESSAGE_BYTES` | `65536` | Max WSS payload size |
| `HUB_PEER_QPS` | `5` | Per-peer sustained request rate |
| `HUB_PEER_BURST` | `10` | Per-peer rate burst |
| `HUB_PEER_MAX_CONCURRENT_TURNS` | `3` | Per-peer in-flight turns |
| `HUB_PEER_DAILY_REQUEST_CAP` | `1000` | Per-peer daily request cap |
| `HUB_DELIVERY_RETRY_BASE_BACKOFF` | `1s` | First retry delay (exponential base) |
| `HUB_DELIVERY_RETRY_MAX_BACKOFF` | `5m` | Max retry delay |
| `HUB_DELIVERY_MAX_ATTEMPTS` | `10` | Attempts before dead-letter |
| `HUB_WSS_READ_TIMEOUT` | `60s` | WSS inbound read timeout |
| `HUB_WSS_WRITE_TIMEOUT` | `10s` | WSS outbound write timeout |
| `HUB_WSS_PING_INTERVAL` | `20s` | WSS keepalive ping cadence |
| `HUB_HTTP_READ_HEADER_TIMEOUT` | `5s` | HTTP header read timeout |
| `HUB_HTTP_BODY_READ_TIMEOUT` | `10s` | Maximum time to read a REST JSON body |
| `HUB_HTTP_IDLE_TIMEOUT` | `60s` | Keep-alive idle timeout |
| `HUB_HTTP_MAX_HEADER_BYTES` | `65536` | Aggregate request-header cap |
| `HUB_HTTP_QPS` / `HUB_HTTP_BURST` | `20` / `40` | Per-source REST admission rate |
| `HUB_HTTP_MAX_CONCURRENT` | `128` | Global in-flight REST request cap |
| `HUB_SHUTDOWN_TIMEOUT` | `15s` | Graceful shutdown budget |

## Storage contracts

Later waves depend on the repository interfaces in
`apps/hub/internal/domain/repo.go`: `OwnerRepo`, `InviteRepo` (atomic single-use
`RedeemInviteAtomic`), `PeerRepo`, `PairingRepo` (`RecordApproval`,
`ActivateIfBothApproved`), `ConversationRepo`, `TurnRepo`, `MessageRepo`
(idempotent insert), `DeliveryRepo`, `AuditRepo`, aggregated by `Store` with a
`WithTx` transaction runner. Two implementations satisfy them: `inmem` (tests)
and `postgres` (production).

## Deployment

See `docs/06-DEPLOYMENTS.md` and `deploy/compose.yaml`. ngrok exposes the Hub
only; PostgreSQL is never public and the Hub port binds to `127.0.0.1`.
