# @openclaw/superlink

OpenClaw **SuperLink** plugin and peer CLI for owner-mediated, cryptographically-paired messaging over the SuperLink Hub.

## Peer installation

After installing the plugin, a machine with no `SUPERLINK_ROLE` starts unconfigured and registers only the local `superlink` command and idle peer service. In the dashboard, create an invite, verify the public Hub URL, then run `openclaw superlink join <KODE>` using the displayed one-time code. The peer still requires the owner's pairing approval; after pairing, configure its local A2A URL and `SUPERLINK_A2A_BEARER` if they are not already set.

The legacy `superlink-peer join --token <TOKEN> --hub <URL>` form remains supported. Invite codes contain a secret and should be handled like invite tokens.

Paket ini berisi plugin peer, CLI, dan inti kontrak kabel yang mencerminkan Hub Go byte demi byte:

- `protocol/`: tipe envelope WSS v1 + `validateEnvelope` fail-closed dan predikat ACL jenis pesan (cermin `packages/protocol/v1`).
- `crypto/`: kunci Ed25519 (`node:crypto`), empat konstruksi pesan bertanda tangan kanonis, `fingerprint`, `deriveSAS`.
- `hub-client/`: klien REST bertipe untuk API owner (fetch, base URL, bearer diinjeksi).
- `peer/`: layanan WSS peer, pairing/`join`, adapter A2A, kebijakan lokal (`local-policy.json`) dan audit.
- `owner/`: CLI sisi owner (`superlink-owner`).
- `admin/`: `superlink-admin setup` (pemasang Hub + dashboard native, PostgreSQL privat otomatis).
- `inventory/`: inventaris agent dan skill.
- `sdk/`: antarmuka adapter ke host OpenClaw.

Perintah CLI: `superlink-peer`, `superlink-owner`, `superlink-inventory`, `superlink-admin`. Konfigurasi: [docs/configuration.md](../../docs/configuration.md). Instalasi: [docs/installation.md](../../docs/installation.md).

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
