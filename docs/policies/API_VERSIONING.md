# API and Protocol Versioning Policy

## What is versioned

| Surface | Version marker | Location |
|---|---|---|
| Peer ↔ Hub message envelope (WSS) | `v1` in the schema/package | `packages/protocol/schema/v1`, `packages/protocol/v1` |
| Hub REST (peer, owner, admin) | versioned path prefix where present; otherwise follows the product version | `apps/hub` |
| The four signed-message constructions | contract vectors | `tests/contract` |
| Database schema | migration number `NNNN_*.sql` | `apps/hub/migrations` |
| Configuration | environment variable names and file formats | [configuration.md](../configuration.md) |

## Compatibility rules

1. **Adding** a field/endpoint/kind is compatible (MINOR). Receivers **must** ignore unknown fields,
   except in signed messages whose canonicalization is frozen.
2. **Changing the meaning, removing, or tightening validation** of valid input is *breaking* (MAJOR),
   except for [Security tightening](RELEASE_POLICY.md#security-tightening).
3. Signed-message constructions **must not change** within one MAJOR. Changes are made with a new construction
   version that runs side by side first. The vectors in `tests/contract` guard this; changing a vector
   means MAJOR.
4. **A new Hub must serve old peers** within the same MAJOR. A new peer against an old Hub is not guaranteed;
   upgrade the Hub first, then peers ([upgrading](../upgrading.md)).
5. Database migrations only move forward and are additive within one MINOR (add tables/columns/indexes).
   Removing or changing a column type happens only in a MAJOR, in two stages (add → migrate data → remove).

## Protocol changes

A protocol change requires: an updated JSON schema, new contract vectors, tests on both sides (Go and TypeScript),
and a CHANGELOG entry. A breaking change needs a short ADR in `docs/design/`.
