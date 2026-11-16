// Hub-only black-box coverage for docs/05-TESTING.md ENR-01..06 and
// PAIR-01..08, driven against a real Go Hub binary, real ephemeral Postgres,
// and the real @openclaw/superlink wire code (no mocks). See tests/e2e/README.md
// for which parts of each ID require a real native OpenClaw agent or
// plugin/agent-layer sender-identity enforcement and are therefore out of
// this harness's reach.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient, HubError, OwnerCommands, PeerIdentityStore, approvalMessage, joinPairing, } from "@openclaw/superlink";
import { setupTestEnv, startHub } from "../harness/index.js";
import { assertNeverConnects, redeemAsRawPeer } from "./support/raw-peer.js";
test("enrollment & pairing (ENR-01/02/04/06, PAIR-01/02/03/04/06/07)", async (t) => {
    const env = await setupTestEnv();
    try {
        await t.test("ENR-01 mutual-pairing valid: peer only reaches ACTIVE after both approvals", async () => {
            const enrolled = await env.enrollPeer(`enr01-${randomUUID()}`);
            const pairing = await env.commands.getPairing(enrolled.pairingId);
            assert.equal(pairing.state, "active");
            const peers = await env.commands.listPeers();
            const view = peers.peers.find((p) => p.id === enrolled.peerId);
            assert.ok(view, "enrolled peer must appear in listPeers");
            assert.equal(view.status, "active");
            enrolled.peer.disconnect();
        });
        await t.test("PAIR-01 (Hub backstop only) mint-invite requires an authenticated owner bearer; " +
            "full public-chat/command gating lives in the TS CLI/tool layer, out of this harness's reach", async () => {
            const unauthenticatedClient = new HubClient({ baseUrl: env.hub.baseUrl });
            await assert.rejects(unauthenticatedClient.mintInvite({ label: "x", liveGuard: env.guard.mint("peer.invite", "").proof }), (err) => err instanceof HubError && err.status === 401);
            await assert.rejects(env.client.mintInvite({ label: "x", liveGuard: env.guard.mint("peer.invite", "").proof }, "garbage-bearer-value"), (err) => err instanceof HubError && err.status === 401);
        });
        await t.test("ENR-02 / PAIR-06 concurrent redemption of a stolen/shared invite: exactly one wins, " +
            "the winner still isn't ACTIVE, and the owner can reject and reissue", async () => {
            const label = `enr02-${randomUUID()}`;
            const invite = await env.commands.invite(label);
            const settled = await Promise.allSettled([
                redeemAsRawPeer(env.client, invite.token),
                redeemAsRawPeer(env.client, invite.token),
            ]);
            const fulfilled = settled.filter((r) => r.status === "fulfilled");
            const rejected = settled.filter((r) => r.status === "rejected");
            assert.equal(fulfilled.length, 1, "exactly one concurrent redemption of the same invite should succeed");
            assert.equal(rejected.length, 1, "the other concurrent redemption should be rejected");
            assert.ok(rejected[0].reason instanceof HubError);
            assert.equal(rejected[0].reason.status, 409);
            const peersAfterRace = await env.commands.listPeers();
            assert.equal(peersAfterRace.peers.filter((p) => p.label === label).length, 1, "only one peer should ever be created from a single-use invite");
            const winningPairingId = fulfilled[0].value.redeem.pairingId;
            const afterRace = await env.commands.getPairing(winningPairingId);
            assert.notEqual(afterRace.state, "active", "redeeming is not enrolling: no second approval exists yet");
            await env.commands.reject(winningPairingId, "redeemed by an unverified party");
            const afterReject = await env.commands.getPairing(winningPairingId);
            assert.equal(afterReject.state, "rejected");
            const reissued = await env.commands.invite(label);
            const reissuedPeer = env.newPeer();
            const reissuedJoined = await reissuedPeer.join(reissued.token);
            await env.commands.approve({
                pairingId: reissuedJoined.pairingId,
                expectedBFingerprint: reissuedJoined.peerBFingerprint,
            });
            const reissuedPairing = await env.commands.getPairing(reissuedJoined.pairingId);
            assert.equal(reissuedPairing.state, "active");
            reissuedPeer.disconnect();
        });
        await t.test("ENR-04 forged/altered invite token fails proof-of-possession; no state is leaked", async () => {
            const label = `enr04-${randomUUID()}`;
            const invite = await env.commands.invite(label);
            const forgedToken = `${invite.token}x`;
            // An altered token hashes to a value with no matching invite row, so the
            // Hub rejects it as not-found (404) at the single-use-token lookup --
            // the same uniform signal a never-issued token would get, rather than
            // leaking that *a* valid-looking invite exists in some other state.
            await assert.rejects(redeemAsRawPeer(env.client, forgedToken), (err) => err instanceof HubError && err.status === 404);
            const peersAfter = await env.commands.listPeers();
            assert.ok(!peersAfter.peers.some((p) => p.label === label), "a forged redemption must not create a peer");
        });
        await t.test("PAIR-02 redeem without local approval leaves the peer PENDING, no active credential", async () => {
            const label = `pair02-${randomUUID()}`;
            const invite = await env.commands.invite(label);
            const { redeem } = await redeemAsRawPeer(env.client, invite.token);
            const pairing = await env.commands.getPairing(redeem.pairingId);
            assert.equal(pairing.state, "join_requested");
            const peers = await env.commands.listPeers();
            const view = peers.peers.find((p) => p.label === label);
            assert.ok(view);
            assert.equal(view.status, "pending_b");
        });
        await t.test("PAIR-03 peer-side OOB verification failure aborts the join before approve-local", async () => {
            const invite = await env.commands.invite(`pair03-${randomUUID()}`);
            const configDir = mkdtempSync(join(tmpdir(), "superlink-e2e-pair03-"));
            const store = new PeerIdentityStore(configDir);
            const hub = new HubClient({ baseUrl: env.hub.baseUrl });
            let verificationSeen = false;
            const result = await joinPairing({ token: invite.token, hubBaseUrl: env.hub.baseUrl }, {
                hub,
                store,
                confirm: () => {
                    verificationSeen = true;
                    return false;
                },
            });
            assert.equal(verificationSeen, true);
            assert.equal(result.approved, false);
            assert.equal(store.loadKeyPair(), null, "a rejected OOB check must never persist a peer key");
            assert.equal(store.loadMetadata(), null, "a rejected OOB check must never persist pairing metadata");
            const pairing = await env.commands.getPairing(result.pairingId);
            assert.equal(pairing.state, "join_requested", "approve-local must never be called after a rejected OOB check");
        });
        await t.test("PAIR-04 owner rejects a join request: peer REJECTED, key never becomes usable", async () => {
            const invite = await env.commands.invite(`pair04-${randomUUID()}`);
            const peer = env.newPeer();
            const joined = await peer.join(invite.token);
            await env.commands.reject(joined.pairingId, "unexpected join request");
            const pairing = await env.commands.getPairing(joined.pairingId);
            assert.equal(pairing.state, "rejected");
            const peers = await env.commands.listPeers();
            const view = peers.peers.find((p) => p.id === joined.peerId);
            assert.ok(view);
            assert.equal(view.status, "rejected");
            const pair = peer.store.loadKeyPair();
            assert.ok(pair, "the join flow must have persisted a key locally even though it was rejected");
            await assertNeverConnects(env.hub.baseUrl, joined.peerId, pair.privateKey);
        });
        await t.test("ENR-06 / PAIR-08 owner revoke force-disconnects a live peer and permanently blocks reconnection", async () => {
            const enrolled = await env.enrollPeer(`enr06-${randomUUID()}`);
            await env.commands.revoke(enrolled.peerId, "no longer trusted");
            // Give the server a brief moment to force-close the live socket.
            await new Promise((resolve) => setTimeout(resolve, 500));
            assert.throws(() => enrolled.peer.sendAnswer(randomUUID(), randomUUID(), "should never be sent"), /peer connection is not open/);
            const peers = await env.commands.listPeers();
            const view = peers.peers.find((p) => p.id === enrolled.peerId);
            assert.ok(view);
            assert.equal(view.status, "revoked");
            const pair = enrolled.peer.store.loadKeyPair();
            assert.ok(pair);
            await assertNeverConnects(env.hub.baseUrl, enrolled.peerId, pair.privateKey);
            enrolled.peer.disconnect();
        });
        await t.test("PAIR-07 a signed approval replayed onto a different pairing is rejected", async () => {
            const inviteA = await env.commands.invite(`pair07-a-${randomUUID()}`);
            const inviteB = await env.commands.invite(`pair07-b-${randomUUID()}`);
            const peerA = env.newPeer();
            const peerB = env.newPeer();
            const joinedA = await peerA.join(inviteA.token);
            const joinedB = await peerB.join(inviteB.token);
            const pairingA = await env.commands.getPairing(joinedA.pairingId);
            const approvalMessageForA = approvalMessage({
                pairingId: joinedA.pairingId,
                inviteId: pairingA.inviteId,
                ownerAFingerprint: joinedA.ownerAFingerprint,
                peerBFingerprint: joinedA.peerBFingerprint,
                verificationNonceHashHex: pairingA.verificationNonceHash,
                expiresAtUnix: Math.floor(Date.parse(pairingA.expiresAt) / 1000),
                side: "OWNER_A",
            });
            const validSignatureForA = Buffer.from(env.owner.identity.sign(approvalMessageForA)).toString("base64");
            // A live-guard proof minted for pairing B's resource id, spent against
            // pairing A's approve-owner endpoint: the signature itself is valid,
            // only the guard's resource binding is wrong.
            const guardBoundToB = env.guard.mint("pairing.approve", joinedB.pairingId);
            await assert.rejects(env.client.approveOwner(joinedA.pairingId, {
                expectedBFingerprint: joinedA.peerBFingerprint,
                signature: validSignatureForA,
                liveGuard: guardBoundToB.proof,
            }), (err) => err instanceof HubError && err.status === 403);
            const pairingAfter = await env.commands.getPairing(joinedA.pairingId);
            assert.equal(pairingAfter.state, "pending_a_approval", "the misbound approval attempt must not stick");
            peerA.disconnect();
            peerB.disconnect();
        });
    }
    finally {
        await env.teardown();
    }
});
test("ENR-03 invite expiry: redemption after TTL is rejected, no credential issued", async () => {
    const env = await setupTestEnv({ hubExtraEnv: { HUB_INVITE_TTL: "1s" } });
    try {
        const label = `enr03-${randomUUID()}`;
        const invite = await env.commands.invite(label);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await assert.rejects(redeemAsRawPeer(env.client, invite.token), (err) => err instanceof HubError && err.status === 409);
        const peersAfter = await env.commands.listPeers();
        assert.ok(!peersAfter.peers.some((p) => p.label === label), "an expired-invite redemption must not create a peer");
    }
    finally {
        await env.teardown();
    }
});
test("ENR-05 / PAIR-05 Hub restart: a half-approved pairing survives WITHOUT activating, " +
    "and an already-active peer's credential survives and reconnects without re-joining", async () => {
    const env = await setupTestEnv();
    try {
        // PAIR-05: only B has approved so far (pending_a_approval). A restart
        // must never spuriously activate it.
        const halfInvite = await env.commands.invite(`pair05-${randomUUID()}`);
        const halfPeer = env.newPeer();
        const halfJoined = await halfPeer.join(halfInvite.token);
        const halfBefore = await env.commands.getPairing(halfJoined.pairingId);
        assert.equal(halfBefore.state, "pending_a_approval");
        // ENR-05: a fully-active peer, to prove its credential survives the restart.
        const activeEnrolled = await env.enrollPeer(`enr05-${randomUUID()}`);
        activeEnrolled.peer.disconnect();
        await env.hub.stop();
        const newHub = await startHub({
            databaseUrl: env.postgres.connectionString,
            ownerId: env.owner.hubEnv.HUB_OWNER_ID,
            ownerApiTokenSha256: env.owner.hubEnv.HUB_OWNER_API_TOKEN_SHA256,
            ownerGrantSecret: env.owner.hubEnv.HUB_OWNER_GRANT_SECRET,
            ownerPublicKeyBase64Url: env.owner.hubEnv.HUB_OWNER_PUBLIC_KEY,
        });
        try {
            const client2 = new HubClient({ baseUrl: newHub.baseUrl, bearer: env.owner.bearerToken });
            const commands2 = new OwnerCommands({ client: client2, identity: env.owner.identity, guard: env.guard });
            const halfAfterRestart = await commands2.getPairing(halfJoined.pairingId);
            assert.equal(halfAfterRestart.state, "pending_a_approval", "a restart must never activate a pairing with only one signed approval recorded");
            await commands2.approve({
                pairingId: halfJoined.pairingId,
                expectedBFingerprint: halfJoined.peerBFingerprint,
            });
            const halfFinal = await commands2.getPairing(halfJoined.pairingId);
            assert.equal(halfFinal.state, "active");
            const activeAfterRestart = await commands2.getPairing(activeEnrolled.pairingId);
            assert.equal(activeAfterRestart.state, "active");
            activeEnrolled.peer.hubBaseUrl = newHub.baseUrl;
            await activeEnrolled.peer.connect();
            const peersAfter = await commands2.listPeers();
            const view = peersAfter.peers.find((p) => p.id === activeEnrolled.peerId);
            assert.ok(view);
            assert.equal(view.status, "active");
            activeEnrolled.peer.disconnect();
            halfPeer.disconnect();
        }
        finally {
            await newHub.stop();
        }
    }
    finally {
        await env.teardown();
    }
});
//# sourceMappingURL=00-enrollment-pairing.test.js.map