// Ties an ephemeral Postgres + a real Hub process + an owner identity +
// simulated peers together for one test file's before()/after() hooks.
import { startEphemeralPostgres } from "./postgres.js";
import { startHub } from "./hub-process.js";
import { createOwnerFixture } from "./owner.js";
import { SimulatedPeer } from "./peer.js";
import { HubClient, LiveGuardSigner, OwnerCommands, OwnerConversations } from "@openclaw/superlink";
export async function setupTestEnv(opts = {}) {
    const postgres = await startEphemeralPostgres();
    const owner = createOwnerFixture();
    let hub;
    try {
        hub = await startHub({
            databaseUrl: postgres.connectionString,
            ownerId: owner.hubEnv.HUB_OWNER_ID,
            ownerApiTokenSha256: owner.hubEnv.HUB_OWNER_API_TOKEN_SHA256,
            ownerGrantSecret: owner.hubEnv.HUB_OWNER_GRANT_SECRET,
            ownerPublicKeyBase64Url: owner.hubEnv.HUB_OWNER_PUBLIC_KEY,
            ...(opts.hubExtraEnv !== undefined ? { extraEnv: opts.hubExtraEnv } : {}),
        });
    }
    catch (err) {
        await postgres.stop();
        throw err;
    }
    const client = new HubClient({ baseUrl: hub.baseUrl, bearer: owner.bearerToken });
    const guard = new LiveGuardSigner({ signer: { sign: (message) => owner.identity.sign(message) } });
    const commands = new OwnerCommands({ client, identity: owner.identity, guard });
    const conversations = new OwnerConversations({ client, guard });
    const peers = [];
    function newPeer() {
        const peer = new SimulatedPeer(hub.baseUrl);
        peers.push(peer);
        return peer;
    }
    async function enrollPeer(label, connectOpts) {
        const invite = await commands.invite(label);
        const peer = newPeer();
        const joined = await peer.join(invite.token);
        await commands.approve({ pairingId: joined.pairingId, expectedBFingerprint: joined.peerBFingerprint });
        await peer.connect(connectOpts);
        return { peer, peerId: joined.peerId, pairingId: joined.pairingId, label };
    }
    async function teardown() {
        for (const peer of peers)
            peer.disconnect();
        await hub.stop();
        await postgres.stop();
    }
    return { postgres, hub, owner, client, commands, conversations, guard, newPeer, enrollPeer, teardown };
}
//# sourceMappingURL=env.js.map