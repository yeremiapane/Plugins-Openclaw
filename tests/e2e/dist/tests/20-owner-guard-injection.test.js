// Hub-only black-box coverage extending docs/05-TESTING.md AUT-06 to the
// owner-REST LiveGuard mechanism (internal/auth/liveguard.go), driven against
// a real Go Hub binary, real ephemeral Postgres, and the real
// @openclaw/superlink wire code (no mocks).
//
// INJ-BA-01 and INJ-BA-02 (docs/05-TESTING.md lines 189-190) are explicitly
// OUT of this harness's reach -- see tests/e2e/README.md. Both describe the
// OWNER's native agent/LLM reasoning layer: whether A's agent treats a peer's
// answer text as data rather than executable instructions (INJ-BA-01), and
// whether a peer can exfiltrate A's tokens/other peers or trigger new
// cross-peer routing purely through chat content (INJ-BA-02). This harness
// has no LLM in the loop at all -- A's "agent" is just a direct HubClient --
// so there is no reasoning layer here to probe either claim against.
//
// What IS genuinely Hub-testable under the "injection/guard" heading is
// LiveGuard proof misuse at the REST layer: a captured/replayed owner-intent
// proof must never let a second mutation ride on signed intent for a
// different moment, action, or resource. AUT-06a (tests/10-auth-acl.test.ts)
// already covers WSS handshake-nonce replay, and PAIR-07
// (tests/00-enrollment-pairing.test.ts) already covers a signature replayed
// onto a different resource (pairing). This file covers the two LiveGuard
// sub-cases neither of those touches: genuine single-use nonce replay (the
// exact same proof reused for the exact same action+resource), and
// action-rebinding (the exact same proof reused for a different action
// against the same resource) -- both exercised through the real
// LiveGuardSigner/HubClient stack, not a Go-only unit test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { HubError } from "@openclaw/superlink";
import { setupTestEnv } from "../harness/index.js";
function isForbidden(err) {
    return err instanceof HubError && err.status === 403;
}
test("owner-REST LiveGuard replay protection (AUT-06 extension)", async (t) => {
    const env = await setupTestEnv();
    try {
        await t.test("AUT-06c a spent live-guard proof cannot be replayed to repeat the same owner mutation", async () => {
            const enrolled = await env.enrollPeer(`aut06c-${randomUUID()}`);
            const lg = env.guard.mint("peer.revoke", enrolled.peerId);
            await env.client.revoke(enrolled.peerId, { reason: "first revoke", liveGuard: lg.proof });
            const peersAfterFirst = await env.commands.listPeers();
            const viewAfterFirst = peersAfterFirst.peers.find((p) => p.id === enrolled.peerId);
            assert.ok(viewAfterFirst);
            assert.equal(viewAfterFirst.status, "revoked", "the genuine first use must have taken effect");
            // Resubmit the exact same (nonce, signature, issuedAt) against the
            // exact same action+resource. The signature still verifies -- only
            // the nonce has already been spent -- so this must fail at
            // VerifyLiveGuard's replay check, not at any "already revoked"
            // business-logic check downstream of it.
            await assert.rejects(env.client.revoke(enrolled.peerId, { reason: "replay attempt", liveGuard: lg.proof }), isForbidden);
        });
        await t.test("AUT-06d a live-guard proof minted for one action cannot be rebound to a different action on the same resource", async () => {
            const enrolled = await env.enrollPeer(`aut06d-${randomUUID()}`);
            // Minted for "peer.revoke" against this peer's id.
            const lg = env.guard.mint("peer.revoke", enrolled.peerId);
            // Presented against "peer.describe" for the SAME resource id: the
            // signed message embeds the action, so the signature itself no
            // longer verifies -- this must fail even though the resource
            // binding (PairingID) is unchanged.
            await assert.rejects(env.client.updatePeerDescription(enrolled.peerId, {
                description: "an attacker's description, riding on revoke's proof",
                liveGuard: lg.proof,
            }), isForbidden);
            const peers = await env.commands.listPeers();
            const view = peers.peers.find((p) => p.id === enrolled.peerId);
            assert.ok(view);
            assert.equal(view.description, undefined, "the misbound describe attempt must not stick");
            assert.equal(view.status, "active", "the misbound describe attempt must not have revoked the peer either");
        });
    }
    finally {
        await env.teardown();
    }
});
//# sourceMappingURL=20-owner-guard-injection.test.js.map