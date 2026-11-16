// Raw peer-side WSS primitives that bypass PeerConnection's client-side
// allowedFromPeer() guard (wss-client.ts:148-150) and perform the
// hello/challenge/proof handshake by hand. These exist only to prove that
// the Hub itself -- not the TS client library -- rejects a forbidden
// peer-sent kind, a wrong-peer conversation reference, and a replayed
// handshake nonce. Real test traffic (ANSWER, CLARIFICATION_REQUEST) should
// keep using SimulatedPeer/PeerConnection; only use this for cases the
// client guard would otherwise prevent constructing at all.
import { randomUUID } from "node:crypto";
import { sign, peerAuthMessage } from "@openclaw/superlink";
// Not re-exported from packages/openclaw-superlink/src/index.ts; this is the
// same literal hardcoded by wss-client.ts's own SUPERLINK_WS_SUBPROTOCOL.
const SUBPROTOCOL = "superlink.v1";
function wsCtor() {
    const ctor = globalThis.WebSocket;
    if (typeof ctor !== "function") {
        throw new Error("global WebSocket is unavailable; run on Node >=22");
    }
    return ctor;
}
function connectUrl(hubBaseUrl) {
    return `${hubBaseUrl.replace(/\/+$/, "").replace(/^http/i, "ws")}/v1/peer/connect`;
}
function parseFrame(data) {
    const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : null;
    if (text === null)
        throw new Error("raw-ws-peer: non-text frame");
    return JSON.parse(text);
}
async function waitForOpen(socket, timeoutMs) {
    if (socket.readyState === 1)
        return;
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("raw-ws-peer: open timed out")), timeoutMs);
        socket.onopen = () => {
            clearTimeout(timer);
            resolve();
        };
        socket.onerror = (ev) => {
            clearTimeout(timer);
            reject(new Error(`raw-ws-peer: socket error before open: ${String(ev)}`));
        };
    });
}
async function waitForOneFrame(socket, timeoutMs) {
    return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("raw-ws-peer: frame wait timed out")), timeoutMs);
        socket.onmessage = (ev) => {
            clearTimeout(timer);
            try {
                resolve(parseFrame(ev.data));
            }
            catch (err) {
                reject(err);
            }
        };
        socket.onclose = (ev) => {
            clearTimeout(timer);
            reject(new Error(`raw-ws-peer: socket closed while awaiting a frame (code ${String(ev.code)}, reason "${ev.reason}")`));
        };
    });
}
function baseEnvelope(partial) {
    return {
        version: 1,
        messageId: randomUUID(),
        timestamp: new Date().toISOString(),
        ...partial,
    };
}
/** Performs the real hello -> challenge -> proof -> connected handshake, then
 * hands back a socket whose sendRaw() can emit any kind/shape -- used where a
 * test must prove the Hub (not PeerConnection) enforces an invariant. */
export async function connectRawPeer(hubBaseUrl, peerId, privateKey, timeoutMs = 5000) {
    const Ctor = wsCtor();
    const socket = new Ctor(connectUrl(hubBaseUrl), SUBPROTOCOL);
    await waitForOpen(socket, timeoutMs);
    socket.send(JSON.stringify({ type: "hello", peerId }));
    const challenge = await waitForOneFrame(socket, timeoutMs);
    if (challenge["type"] !== "challenge" || typeof challenge["nonce"] !== "string") {
        throw new Error(`raw-ws-peer: expected challenge frame, got ${JSON.stringify(challenge)}`);
    }
    const nonce = new Uint8Array(Buffer.from(challenge["nonce"], "base64"));
    const signature = sign(privateKey, peerAuthMessage(peerId, nonce));
    socket.send(JSON.stringify({ type: "proof", signature: Buffer.from(signature).toString("base64") }));
    const connected = await waitForOneFrame(socket, timeoutMs);
    if (connected["type"] !== "connected") {
        throw new Error(`raw-ws-peer: handshake rejected: ${JSON.stringify(connected)}`);
    }
    return {
        peerId,
        consumedNonce: nonce,
        sendRaw: (obj) => socket.send(JSON.stringify(obj)),
        sendEnvelope: (partial) => socket.send(JSON.stringify(baseEnvelope(partial))),
        nextFrame: (t = timeoutMs) => waitForOneFrame(socket, t),
        waitForClose: (t = timeoutMs) => new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("raw-ws-peer: waitForClose timed out")), t);
            socket.onclose = (ev) => {
                clearTimeout(timer);
                resolve({ code: ev.code, reason: ev.reason });
            };
        }),
        close: () => socket.close(),
    };
}
/**
 * Opens a fresh connection and completes hello/challenge as normal, but signs
 * and sends `staleNonce` (captured from a different, already-completed
 * handshake) instead of the nonce the Hub just issued for this connection.
 * The Hub's challengeStore deletes a nonce the instant it's consumed
 * (challenge.go:140-158), so presenting it again can never match a live
 * entry -- this is exactly a replay attempt, modeled without needing a
 * window where the same nonce is simultaneously valid twice.
 */
export async function attemptHandshakeWithStaleNonce(hubBaseUrl, peerId, privateKey, staleNonce, timeoutMs = 5000) {
    const Ctor = wsCtor();
    const socket = new Ctor(connectUrl(hubBaseUrl), SUBPROTOCOL);
    await waitForOpen(socket, timeoutMs);
    socket.send(JSON.stringify({ type: "hello", peerId }));
    const challenge = await waitForOneFrame(socket, timeoutMs);
    if (challenge["type"] !== "challenge") {
        throw new Error(`raw-ws-peer: expected challenge frame, got ${JSON.stringify(challenge)}`);
    }
    // Deliberately ignore challenge.nonce and sign+send the stale one instead.
    const signature = sign(privateKey, peerAuthMessage(peerId, staleNonce));
    socket.send(JSON.stringify({ type: "proof", signature: Buffer.from(signature).toString("base64") }));
    return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("raw-ws-peer: expected the Hub to close the socket, it did not")), timeoutMs);
        socket.onclose = (ev) => {
            clearTimeout(timer);
            resolve({ code: ev.code, reason: ev.reason });
        };
        socket.onmessage = (ev) => {
            clearTimeout(timer);
            reject(new Error(`raw-ws-peer: expected close, got a frame instead: ${JSON.stringify(parseFrame(ev.data))}`));
        };
    });
}
//# sourceMappingURL=raw-ws-peer.js.map