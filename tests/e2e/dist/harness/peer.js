// A simulated peer: real PeerIdentityStore + joinPairing + PeerConnection
// (the real @openclaw/superlink peer-side wire code), not a second mock
// implementation. Not a real OpenClaw agent — see tests/e2e/README.md.
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient, PeerConnection, PeerIdentityStore, joinPairing, } from "@openclaw/superlink";
const CONNECT_TIMEOUT_MS = 10_000;
export class SimulatedPeer {
    store;
    hubBaseUrl;
    hub;
    conn = null;
    peerId = null;
    inbox = [];
    waiters = [];
    invalidInbound = [];
    constructor(hubBaseUrl) {
        this.hubBaseUrl = hubBaseUrl;
        this.hub = new HubClient({ baseUrl: hubBaseUrl });
        const configDir = mkdtempSync(join(tmpdir(), "superlink-e2e-peer-"));
        this.store = new PeerIdentityStore(configDir);
    }
    /** Redeems an invite token (out-of-band confirmation auto-approved). */
    async join(inviteToken) {
        let sas = "";
        let peerBFingerprint = "";
        const result = await joinPairing({ token: inviteToken, hubBaseUrl: this.hubBaseUrl }, {
            hub: this.hub,
            store: this.store,
            confirm: (v) => {
                sas = v.sas;
                peerBFingerprint = v.peerBFingerprint;
                return true;
            },
        });
        if (!result.approved) {
            throw new Error("SimulatedPeer.join: peer-side approval was rejected");
        }
        return {
            peerId: result.peerId,
            pairingId: result.pairingId,
            ownerAFingerprint: result.ownerAFingerprint,
            peerBFingerprint,
            sas,
        };
    }
    /** Opens the real WSS connection and completes the challenge/PoP handshake.
     * `autoAck: false` (default true) models a peer whose ACK never makes it
     * back to the Hub -- use ack() to send one by hand when a test needs that. */
    async connect(opts = {}) {
        const meta = this.store.loadMetadata();
        const pair = this.store.loadKeyPair();
        if (meta === null || pair === null) {
            throw new Error("SimulatedPeer.connect: join() must succeed before connect()");
        }
        this.peerId = meta.peerId;
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(`SimulatedPeer.connect: timed out after ${CONNECT_TIMEOUT_MS}ms`));
            }, CONNECT_TIMEOUT_MS);
            const conn = new PeerConnection({
                hubBaseUrl: this.hubBaseUrl,
                peerId: meta.peerId,
                privateKey: pair.privateKey,
                heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 30_000,
                backoff: { baseDelayMs: 100, maxDelayMs: 2_000 },
                autoAck: opts.autoAck ?? true,
                onConnected: () => {
                    clearTimeout(timer);
                    resolve();
                },
                onInbound: (env) => this.deliver(env),
                onInvalidInbound: (reason) => this.invalidInbound.push(reason),
            });
            this.conn = conn;
            conn.start();
        });
    }
    /** Manually ACKs a delivered envelope by its messageId -- for tests that
     * connect with `autoAck: false` to model a lost/delayed ACK and then send
     * the real one later, on their own schedule. */
    ack(deliveredMessageId) {
        return this.send({ type: "ACK", replyTo: deliveredMessageId });
    }
    disconnect() {
        this.conn?.stop();
        this.conn = null;
    }
    get id() {
        if (this.peerId === null)
            throw new Error("SimulatedPeer: not joined yet");
        return this.peerId;
    }
    deliver(env) {
        const idx = this.waiters.findIndex((w) => w.predicate(env));
        if (idx >= 0) {
            const [w] = this.waiters.splice(idx, 1);
            w?.resolve(env);
            return;
        }
        this.inbox.push(env);
    }
    /** Resolves with the next (already-received or future) matching envelope. */
    async waitForEnvelope(predicate, timeoutMs = 5000) {
        const idx = this.inbox.findIndex(predicate);
        if (idx >= 0) {
            const [env] = this.inbox.splice(idx, 1);
            if (env !== undefined)
                return env;
        }
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.waiters = this.waiters.filter((w) => w.resolve !== wrappedResolve);
                reject(new Error(`SimulatedPeer.waitForEnvelope: timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            const wrappedResolve = (env) => {
                clearTimeout(timer);
                resolve(env);
            };
            this.waiters.push({ predicate, resolve: wrappedResolve });
        });
    }
    async waitForKind(type, timeoutMs = 5000) {
        return this.waitForEnvelope((e) => e.type === type, timeoutMs);
    }
    send(partial) {
        if (this.conn === null)
            throw new Error("SimulatedPeer.send: not connected");
        const env = {
            version: 1,
            messageId: partial.messageId ?? randomUUID(),
            type: partial.type,
            timestamp: new Date().toISOString(),
        };
        if (partial.conversationId !== undefined)
            env.conversationId = partial.conversationId;
        if (partial.turnId !== undefined)
            env.turnId = partial.turnId;
        if (partial.replyTo !== undefined)
            env.replyTo = partial.replyTo;
        if (partial.payload !== undefined)
            env.payload = partial.payload;
        this.conn.sendEnvelope(env);
        return env;
    }
    /** Sends ANSWER; the envelope's own messageId is the Hub message id. */
    sendAnswer(conversationId, turnId, text) {
        return this.send({ type: "ANSWER", conversationId, turnId, payload: { text } });
    }
    /** Sends CLARIFICATION_REQUEST; the returned envelope's messageId is the request id. */
    sendClarificationRequest(conversationId, turnId, text) {
        return this.send({ type: "CLARIFICATION_REQUEST", conversationId, turnId, payload: { text } });
    }
}
//# sourceMappingURL=peer.js.map