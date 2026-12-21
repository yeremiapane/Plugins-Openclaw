# SuperLink

A control plane ("Hub") written in Go that lets one OpenClaw owner ask many external OpenClaw instances
(peers) over outbound WSS. Only the owner may start a conversation; a peer can only answer or ask for clarification
within an active turn. Every peer must go through two-party pairing with a verified fingerprint. All authorization is
fail-closed and persisted in PostgreSQL.

**Version:** see [`VERSION`](VERSION) · [CHANGELOG](CHANGELOG.md) · [License](LICENSE)

## Components

| Component | Location | Description |
|---|---|---|
| Hub | `apps/hub` | Go; REST + WSS, mTLS admin listener, automatic migrations |
| Dashboard | `apps/dashboard` | Go BFF (no external dependencies) + React/Vite UI |
| Peer console | `apps/peerconsole` | Go; loopback page for pairing and the peer's local policy |
| Protocol | `packages/protocol` | envelope v1 schema and shared types |
| Plugin and peer connector | `packages/openclaw-superlink` | OpenClaw plugin, peer connector for any agent with an A2A endpoint (Hermes, etc.), `superlink-admin/-owner/-peer/-inventory` CLIs. Agent map: [docs/installation.md §2.0](docs/installation.md); commands: [docs/commands.md](docs/commands.md); installation by an AI agent: [docs/ai-agent-install.md](docs/ai-agent-install.md) |
| Deploy & ops | `deploy/`, `ops/` | compose, runbooks, native installers, skills and cron |
| Tests | `tests/` | contract vectors and E2E |

## Quick start

Requirements: Go 1.26 (to build from source), Node 22+, PostgreSQL 14+ (or Docker). The full guide, for Docker and
native installs on Windows/Linux/macOS: **[docs/installation.md](docs/installation.md)**.

```sh
# Native Hub + dashboard; a private PostgreSQL is created automatically when --pg-url is not given
superlink-admin setup --release-tag vX.Y.Z      # or --source-dir <repo>, --bin-dir <folder>
```

Peer: `ops/install/install-peer.sh` (or `.ps1`), then `openclaw superlink join <CODE>` with the invite code from the dashboard.

## Documentation

[docs/README.md](docs/README.md) is the index: installation, [configuration](docs/configuration.md),
[architecture](docs/architecture.md), [troubleshooting](docs/troubleshooting.md), [upgrading](docs/upgrading.md),
[release policy](docs/policies/RELEASE_POLICY.md), and [design](docs/design/README.md).
Contributing: [CONTRIBUTING](CONTRIBUTING.md) · Security: [SECURITY](SECURITY.md) · Help: [SUPPORT](SUPPORT.md).

## Repository layout

```
apps/hub/            Hub (Go): cmd/, internal/, migrations/ (0001..0025)
apps/dashboard/      Go BFF + ui/ (React, Vite) -> web/ (build output, embedded)
apps/peerconsole/    local peer console (Go)
packages/protocol/   protocol v1 schemas and types
packages/openclaw-superlink/  TypeScript plugin
deploy/              compose.yaml, .env.example, runbooks/
ops/                 install/ (native installers), peer/, cron/, host-b-skill/
scripts/             check-version.sh, release-notes.sh
tests/               contract/, e2e/
docs/                installation, configuration, architecture, troubleshooting, upgrading, design/, policies/, framework/
templates/srmf/      reusable release-framework template
```

## Build & test (developers)

Requires Go 1.26. From the repo root (the workspace links all Go modules):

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

## Storage contracts

Later waves depend on the repository interfaces in
`apps/hub/internal/domain/repo.go`: `OwnerRepo`, `InviteRepo` (atomic single-use
`RedeemInviteAtomic`), `PeerRepo`, `PairingRepo` (`RecordApproval`,
`ActivateIfBothApproved`), `ConversationRepo`, `TurnRepo`, `MessageRepo`
(idempotent insert), `DeliveryRepo`, `AuditRepo`, aggregated by `Store` with a
`WithTx` transaction runner. Two implementations satisfy them: `inmem` (tests)
and `postgres` (production).

## Releases

One version for the whole product (`VERSION`); a `vX.Y.Z` tag triggers the release workflow, which builds the plugin `.tgz`,
the binaries, and `SHA256SUMS`. Policy: [RELEASE_POLICY](docs/policies/RELEASE_POLICY.md). Framework: [SRMF](docs/framework/SRMF.md).
