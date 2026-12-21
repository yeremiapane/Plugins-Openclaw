# Contributing

Thank you for helping develop SuperLink. This document is short; the full release rules are in
[docs/policies/RELEASE_POLICY.md](docs/policies/RELEASE_POLICY.md).

## Workflow

1. Open an **Issue** (bug or feature request) using the available templates. Security problems must **not**
   be filed as Issues: follow [SECURITY.md](SECURITY.md).
2. Branch from `main`: `feat/<summary>`, `fix/<summary>`, `docs/<summary>`.
3. Change code **and** tests in the same PR. Behaviour changes without tests are not accepted.
4. Update the related documentation and add a line under `[Unreleased]` in `CHANGELOG.md`.
5. Open a pull request using the PR template. All CI checks must be green before review.

## Commit messages (Conventional Commits)

```
<type>[(scope)][!]: <imperative summary, lower case, no trailing period>
```

| Type | Version impact | Example |
|---|---|---|
| `feat` | MINOR | `feat(admin): add private postgres to setup` |
| `fix` | PATCH | `fix(peer): keep acl after icacls` |
| `docs`, `test`, `refactor`, `chore`, `ci`, `build`, `perf` | no version bump | `docs: update installation` |
| a `!` mark or a `BREAKING CHANGE:` footer | MAJOR | `feat(hub)!: require mtls on admin listener` |

Scopes in use: `hub`, `dashboard`, `peerconsole`, `plugin`, `protocol`, `admin`, `peer`, `deploy`,
`ops`, `docs`, `ci`.

## Code standards

- **Go** (Hub, dashboard, peer console, protocol): `gofmt`, `go vet ./...`, and `go test ./...` must be clean. The dashboard
  and peer console have **no external dependencies**; do not add any without discussion.
- **TypeScript** (plugin): `npx tsc` must be clean and `npm test` must pass in `packages/openclaw-superlink`.
- **Secrets:** never commit `.env`, `*.key`, `*.pem`, invite tokens, bearers, or database dumps.
  Logs and error messages must not contain secrets or conversation message content.
- **Safe defaults:** new listeners default to loopback; dangerous features default to off and can only be enabled
  from the machine concerned.
- **Compatibility:** changes to the protocol, database schema, or configuration variables follow
  [API_VERSIONING](docs/policies/API_VERSIONING.md) and [DEPRECATION](docs/policies/DEPRECATION.md), and
  must update [docs/upgrading.md](docs/upgrading.md).

## Running checks locally

```sh
make vet test                                   # Go: hub + protocol
(cd apps/dashboard && go vet . && go test .)    # dashboard
(cd apps/peerconsole && go vet ./... && go test ./...)
(cd packages/openclaw-superlink && npm ci && npx tsc && npm test)
bash scripts/check-version.sh                   # VERSION, package.json, manifest, CHANGELOG in sync
```

Note: on Windows a few plugin tests that depend on POSIX paths fail (5 known tests);
on Linux/CI they should all pass.

## Review

A PR needs at least one approval. Reviewers check: tests, backward compatibility, failure paths
(fail-closed), secret leaks, and documentation/CHANGELOG updates.
