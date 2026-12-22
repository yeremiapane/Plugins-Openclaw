# @openclaw/superlink

OpenClaw **SuperLink** plugin and peer CLI for owner-mediated, cryptographically-paired messaging over the SuperLink Hub.

## Peer installation

After installing the plugin, a machine with no `SUPERLINK_ROLE` starts unconfigured and registers only the local `superlink` command and idle peer service. In the dashboard, create an invite, verify the public Hub URL, then run `openclaw superlink join <CODE>` using the displayed one-time code. The peer still requires the owner's pairing approval; after pairing, `join` finds the OpenClaw (or Hermes) on the same machine, registers a token with it and saves the local A2A URL and token privately in `agent.env`, so nothing else has to be configured. For another A2A agent, pass `--a2a-url` and set `SUPERLINK_A2A_BEARER` once.

The legacy `superlink-peer join --token <TOKEN> --hub <URL>` form remains supported. Invite codes contain a secret and should be handled like invite tokens.

This package contains the peer plugin, the CLIs, and the wire-contract core that mirrors the Go Hub byte for byte:

- `protocol/`: WSS v1 envelope types + a fail-closed `validateEnvelope` and the message-kind ACL predicates (mirrors `packages/protocol/v1`).
- `crypto/`: Ed25519 keys (`node:crypto`), the four canonical signed-message constructions, `fingerprint`, `deriveSAS`.
- `hub-client/`: a typed REST client for the owner API (fetch, base URL, and bearer are injected).
- `peer/`: the peer WSS service, pairing/`join`, the A2A adapter, the local policy (`local-policy.json`) and audit.
- `owner/`: the owner-side CLI (`superlink-owner`).
- `admin/`: `superlink-admin setup` (native Hub + dashboard installer, automatic private PostgreSQL).
- `inventory/`: the agent and skill inventory.
- `sdk/`: the adapter interface to the OpenClaw host.

CLIs: `superlink-peer`, `superlink-owner`, `superlink-inventory`, `superlink-admin` (all commands: [docs/commands.md](../../docs/commands.md)). Configuration: [docs/configuration.md](../../docs/configuration.md). Installation: [docs/installation.md](../../docs/installation.md).

## Design

- **Zero runtime dependencies.** Built entirely on Node built-ins (`node:crypto`, `node:fs`, `node:test`), mirroring the Go side's no-new-dependency ethos. Requires Node >= 22 (the peer WSS client uses the Node global `WebSocket`).
- **Dependency injection / open-closed.** `fetch`, base URL, bearer and the host SDK are all injected via interfaces; nothing an operator must change requires editing code.
- **Fail-closed.** Peer/Hub responses are untrusted; this core only parses and never drives an action from a response. Validation rejects anything not provably conformant.
- **Secret hygiene.** Private keys, tokens, nonces and signatures are never logged; the REST client never copies the Authorization header or request bodies into an error.

## Build & test

```sh
npm install      # dev deps only (typescript, @types/node)
npm run typecheck
npm run build
npm test         # compiles, then runs node --test over dist/
```

### Private key storage

`savePrivateKey` writes a PKCS8-DER key file with mode `0o600` inside a `0o700` directory. On Windows, POSIX modes are best-effort (the ACL model differs); rely on filesystem ACLs / user-profile isolation there.

### Known-answer vectors

The crypto tests assert agreement with the Go Hub using fixtures captured directly from the Hub's own functions (a temporary Go test printed them for fixed inputs, then was removed). See comments in `src/crypto/crypto.test.ts`.
