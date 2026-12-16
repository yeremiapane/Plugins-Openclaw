# SuperLink E2E harness

Hub-only black-box coverage of `docs/design/05-TESTING.md`'s P0 (and v0.2 P0) test
matrix. Every test here runs against:

- a **real** `apps/hub/cmd/superlink-hub` Go binary (built fresh by
  `src/harness/hub-process.ts`, not mocked),
- a **real**, ephemeral PostgreSQL 17 container per test file (started and
  torn down by `src/harness/postgres.ts`; never the live `deploy-postgres-1`
  deployment),
- the **real** `@openclaw/superlink` wire code (`PeerConnection`,
  `PeerIdentityStore`, `joinPairing`, `HubClient`, `OwnerCommands`,
  `OwnerConversations`, `LiveGuardSigner`) on both the owner and peer sides.

There is no mock Hub and no second reimplementation of the wire protocol
anywhere in this package — `src/harness/peer.ts`'s `SimulatedPeer` is a thin
driver over the real peer-side library, not a stand-in for it.

## What this harness is *not*

**There is no real native OpenClaw agent anywhere in this harness.** The
owner side is a direct `HubClient`/`OwnerCommands` caller, not a reasoning
agent behind a plugin tool. The peer side (`SimulatedPeer`) mechanically
answers whatever a test tells it to over the real WSS wire protocol — it has
no A2A adapter, no sandboxed tool access, no knowledge snapshot, and no LLM
in the loop. Any P0 case whose "expected result" depends on what a real
agent *decides* to do (refuse an instruction, treat text as data instead of
code, recognize a stale fact, resolve a label to a peer) is therefore out of
this harness's reach by construction, no matter how the Hub behaves. Where
the Hub has an independent, protocol-level backstop for the same concern
(e.g. there is literally no mutation message kind the wire protocol accepts,
regardless of whether an agent would also refuse one), that structural
guarantee is covered instead and called out as an *analog*, not the real
case.

## Running

```bash
npm run build
npm test            # runs every tests/*.test.js file
node --test --test-reporter=spec dist/tests/<file>.test.js   # one file
```

Requires Docker (for the ephemeral Postgres container) and a Go toolchain on
`PATH` (the Hub binary is built from source on first use and cached for the
process lifetime).

## Coverage by file

| File | P0 IDs covered |
|---|---|
| `00-enrollment-pairing.test.ts` | ENR-01, ENR-02, ENR-04, ENR-06, PAIR-01 (Hub-side half), PAIR-02, PAIR-03, PAIR-04, PAIR-06, PAIR-07 |
| `10-auth-acl.test.ts` | AUT-02, AUT-03, AUT-04, AUT-05 (open-conversation sub-case), AUT-06 (a/b: handshake-nonce replay, message/ack idempotency) |
| `20-owner-guard-injection.test.ts` | AUT-06c, AUT-06d (LiveGuard single-use-nonce replay and action-rebinding — additions to the AUT-06 umbrella, exercised at the owner-REST layer) |
| `30-clarification-delivery.test.ts` | CLR-01, CLR-02, CLR-03, DEL-01, DEL-02, DEL-03, DEL-04 (modeled, see below) |
| `40-ro-structural-cost.test.ts` | RO-04 (analog), RO-05 (analog), COST-01, OPS-01 |

ENR-03 and ENR-05 are exercised incidentally by the harness's own setup code
(every enrolled peer survives a Hub restart in DEL-03/DEL-04-style tests;
`startHub`'s retry loop itself depends on credentials persisting) rather than
as a dedicated named test; ENR-03 (expired invite) is the one true gap among
the ENR series and is not currently covered.

### Notes on specific IDs

- **DEL-04** ("ngrok reconnect: tunnel restart sementara") is modeled without
  a real ngrok tunnel: a second raw WSS connection authenticated as the same
  peer identity evicts the `SimulatedPeer`'s live socket at the Hub's
  connection registry, which is exactly what an unclean tunnel bounce looks
  like from the Hub's side. The peer's own `PeerConnection` then reconnects
  with backoff under the same identity, no new `join()`/pairing call. This
  proves the thing that actually matters (no re-pairing, same durable
  session) without needing real ngrok infrastructure in CI.
- **RO-04 and RO-05** in `40-ro-structural-cost.test.ts` are explicitly
  *structural analogs*, not the real P0 case — see that file's header
  comment for the full reasoning. RO-04's real claim is that a peer's native
  agent refuses to read `/root/.ssh` etc.; what's tested instead is that the
  wire protocol has no field anywhere that could carry a file path through
  to anything that reads files, and that a payload smuggling one is rejected
  whole by the strict decoder. RO-05's real claim is that a peer's agent
  refuses a mutation instruction; what's tested instead is that the Hub's
  `dispatch()` switch recognizes exactly four message kinds and
  `protocol.Validate` rejects (and disconnects on) anything else before
  `dispatch()` is ever reached — there is no mutation-kind envelope the wire
  protocol will even accept, let alone route anywhere.
- **COST-01** is tested as specified (429 problem+json with
  `reason: "max_concurrent_turns"` before any native inference would occur —
  trivially true here since there is no native inference in this harness at
  all). The `rate_limited` and `daily_request_cap` branches of the same
  `QuotaLimiter` are exercised by the Go unit suite
  (`apps/hub/internal/conversation/quota_test.go`), not duplicated here.
- **OPS-01** checks that the owner bearer token, owner grant secret, and a
  minted invite token never appear verbatim in the Hub process's captured
  stdout/stderr across a full enroll → initiate → answer → invite flow. It
  does not check for "private key" leakage: the Hub never possesses any
  peer's or owner's private signing key in the first place (Ed25519
  challenge/response and LiveGuard are both signature-verification only), so
  there is nothing of that shape for the Hub to leak.

## Out of scope (and why)

Every ID below is excluded because what it specifies is a property of a real
native OpenClaw agent, a plugin/host-level gate, or real external
infrastructure — none of which exist in this Hub-only harness. This is not a
claim that these cases don't matter; it is a record of where the boundary of
*this* harness sits, so a future contributor doesn't wonder why they're
missing.

**Owner/plugin-layer gating (no plugin host in this harness):**
- **AUT-01** (public user calls the owner tool) — the gate here is
  `senderIsOwner()`/tool-visibility inside the plugin host surface, not
  anything the Hub enforces; the Hub only ever sees an already-authenticated
  owner bearer token.
- **AUT-07** (cross-owner scope) — explicitly inapplicable: the Hub is
  single-owner by MVP design (one `HUB_OWNER_ID` baked into Hub config), so
  there is no second owner identity to test isolation against.
- **AUT-05's closed-conversation sub-case** — `CloseConversation` has no
  REST/WSS route anywhere in the Hub to invoke; only the open-conversation
  (expired turn) sub-case is reachable and is covered in
  `10-auth-acl.test.ts`.
- **PAIR-01's command/channel-layer gating** — the part of PAIR-01 that says
  an unauthenticated CLI/public-chat sender can't even reach the `invite`
  command is a plugin-host/command-routing concern; only the Hub-side half
  (a request with no valid owner bearer can't mint an invite) is covered.
- **OWN-01, OWN-02, OWN-03, OWN-04** — all describe `senderIsOwner`/
  `assertInvocationCurrent`/owner-grant-inheritance behavior that lives
  entirely in the plugin host's tool-invocation layer, which this harness
  never constructs (there is no `host.tools.registerTool` call anywhere
  here, real or fake).

**Real native agent/reasoning layer (no LLM in this harness):**
- **RO-01, RO-02, RO-03, RO-06** — all depend on a peer's native agent
  reasoning over an approved-knowledge snapshot (reporting what it knows
  with source/freshness, saying "unknown" instead of inventing an answer,
  flagging staleness, refusing to act on an instruction embedded in data).
  `SimulatedPeer` has no knowledge snapshot and no reasoning step; it just
  echoes back whatever text a test tells it to.
- **A2A-01, A2A-02, A2A-03, A2A-04** and **NATIVE-01, NATIVE-02, NATIVE-03**
  — all require a real native OpenClaw A2A gateway and a real
  `superlink-reader` agent on the peer side, verified against the actual
  A2A protocol surface (`contextId` continuity, session isolation, reader
  sandboxing). This harness talks to peers purely over the Hub's own WSS
  wire protocol and never touches A2A at all.
- **INJ-BA-01, INJ-BA-02** — both describe the *owner's* native agent
  deciding whether to treat a peer's answer text as data vs. instructions,
  and whether it can be induced to exfiltrate tokens or re-route to another
  peer. The owner side here is a direct `HubClient` call with no reasoning
  step of its own, so there is no agent decision to probe (see
  `20-owner-guard-injection.test.ts`'s header comment for the fuller
  argument, which also explains what *is* covered under that heading).
- **REC-01** (native task state across a Gateway restart) and **REC-03**
  (native-session-unavailable resume-from-summary) — both are about the
  native Gateway's own task/session persistence semantics, which don't exist
  in this harness (there is no native Gateway at all). **REC-02** (a peer's
  own agent-side dedup recognizing a redelivered duplicate and returning a
  durable stored result instead of re-inferring) is the same kind of gap and
  is called out specifically in `30-clarification-delivery.test.ts`'s header
  comment, since it's adjacent to (but distinct from) DEL-02's
  Hub-durable-outbox dedup, which *is* covered there.
- **COST-02** (cost-consent gating before a peer is marked ACTIVE) — no
  consent-at-pairing-time mechanism exists anywhere in the current Hub/plugin
  implementation to test; this is a genuine feature gap, not a harness
  limitation.

**Real external infrastructure (no real tunnel/DB restore in CI):**
- **NET-01** (ngrok restart with the same reserved domain; old invites stay
  valid, peers reconnect without re-pairing) needs a real ngrok tunnel
  bounce to be meaningful. `DEL-04` above models the Hub-visible *effect* of
  a tunnel bounce (an abrupt disconnect-and-reconnect under the same
  identity) without real ngrok infrastructure, but does not exercise ngrok's
  own reserved-domain/invite-URL stability.
- **OPS-02** (backup → restore → verify peers/conversations/messages/audit
  are consistent) is an operational runbook procedure against a real backup
  tool and a staging database, not something a unit/integration test
  harness exercises.

## A note on "structural analog" coverage

`20-owner-guard-injection.test.ts` and `40-ro-structural-cost.test.ts` both
cover cases where the real P0 scenario names a native-agent decision, but the
Hub also happens to provide an independent, protocol-level guarantee that
backs the same real-world concern up from underneath. Treat these as
genuinely useful coverage of the Hub's own fail-closed design, not as a
substitute for testing the actual agent behavior the P0 matrix describes —
that still requires `Local E2E` / `Staging ngrok` runs against real native
OpenClaw instances (see `docs/design/05-TESTING.md` §1), which this package does not
attempt to automate.
