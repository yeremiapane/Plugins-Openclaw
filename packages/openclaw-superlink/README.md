# @openclaw/superlink

Core library for the OpenClaw **SuperLink** plugin: owner-mediated, cryptographically-paired peer messaging over the SuperLink Hub.

This package contains the **wire-contract core only**. It mirrors the Go Hub's contract byte-for-byte:

- `protocol/` — the v1 WSS envelope types + fail-closed `validateEnvelope`, and the message-kind ACL predicates (mirror of `packages/protocol/v1`).
- `crypto/` — Ed25519 keypair handling (via `node:crypto`, raw 32-byte public keys as the Hub fingerprints them) and the four canonical signed-message constructions (PoP, approval, peer-auth, live-guard) plus `fingerprint` and `deriveSAS`.
- `hub-client/` — a typed REST client for the owner API, with dependency-injected `fetch`, base URL and bearer.
- `sdk/` — the **Fase-0 adapter seam (ADR-002)**: interface-only description of what the plugin needs from the OpenClaw host. No real SDK is imported here; the concrete binding is written and validated against a live OpenClaw in a later wave.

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

## Not in this package (later waves)

- The OpenClaw SDK binding (concrete `OpenClawHost`), tools and commands — P2-2.
- The background peer **WSS** client — P2-3.
