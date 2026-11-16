import { generateEd25519, sign, hashToken, popMessage, PeerConnection, } from "@openclaw/superlink";
function b64(bytes) {
    return Buffer.from(bytes).toString("base64");
}
/** Redeems an invite token directly against the Hub, stopping before
 * approve-local -- for tests that need to observe the mid-enrollment state
 * that `joinPairing()` never exposes. */
export async function redeemAsRawPeer(client, token, pair = generateEd25519()) {
    const proof = sign(pair.privateKey, popMessage(hashToken(token), pair.publicKey));
    const redeem = await client.redeem({
        token,
        peerPublicKey: b64(pair.publicKey),
        proof: b64(proof),
    });
    return { pair, redeem };
}
/**
 * Starts a raw PeerConnection with a tight backoff and asserts it never
 * reaches "connected" within `waitMs`. Used to prove a revoked/rejected
 * peer's key is permanently refused at the challenge stage, without waiting
 * out SimulatedPeer's own 10s connect timeout.
 */
export async function assertNeverConnects(hubBaseUrl, peerId, privateKey, waitMs = 1500) {
    let connected = false;
    const conn = new PeerConnection({
        hubBaseUrl,
        peerId,
        privateKey,
        heartbeatIntervalMs: 30_000,
        backoff: { baseDelayMs: 50, maxDelayMs: 200 },
        onConnected: () => {
            connected = true;
        },
    });
    conn.start();
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    conn.stop();
    if (connected) {
        throw new Error("expected the peer connection to never reach 'connected', but it did");
    }
}
//# sourceMappingURL=raw-peer.js.map