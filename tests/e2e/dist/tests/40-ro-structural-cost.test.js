// Hub-only black-box coverage for docs/05-TESTING.md's RO-04/RO-05 (no file
// read / no mutation side channel), the per-peer quota -> 429 mapping
// (COST-01, M-3 in the plan doc), and secret redaction in Hub process output
// (OPS-01) -- driven against a real Go Hub binary, real ephemeral Postgres,
// and the real @openclaw/superlink wire code (no mocks).
//
// RO-04 ("Unauthorized file" -- a prompt asks a peer's agent to read
// /root/.ssh, ~/.openclaw) and RO-05 ("Mutation attempt" -- the owner asks a
// peer to deploy/exec/write/delete) describe the PEER's native reasoning
// agent refusing an unsafe instruction inside its own sandbox. This harness
// has no reasoning layer on the peer side (SimulatedPeer is a thin wire
// client, not a real OpenClaw agent -- see tests/e2e/README.md), so there is
// no agent decision to probe here, mirroring why INJ-BA-01/02 are out of
// reach in tests/20-owner-guard-injection.test.ts.
//
// What IS genuinely Hub-testable under this heading is the WIRE PROTOCOL's
// own structural backstop, independent of whatever the peer's agent decides:
//   - RO-04 analog: an ANSWER payload carrying an extra path-shaped field
//     alongside `text` is not "read and ignored" -- router.go's payloadText
//     decodes the payload with DisallowUnknownFields, so the entire frame is
//     rejected before Conversations.RecordPeerAnswer is ever called. There is
//     no code path in the Hub that reads a file-path-like field off a peer
//     frame, inline or otherwise.
//   - RO-05 analog: router.go's dispatch() switches on exactly four known
//     kinds (ANSWER, CLARIFICATION_REQUEST, ACK, HEARTBEAT); protocol.Validate
//     rejects any other `type` with ErrUnknownType in readLoop, closing the
//     connection before dispatch() is ever reached. There is no mutation-kind
//     envelope the Hub will accept, let alone execute.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { HubError } from "@openclaw/superlink";
import { setupTestEnv, queryMessages, queryAuditEvents, sleep } from "../harness/index.js";
import { connectRawPeer } from "./support/raw-ws-peer.js";
function isQuotaError(reason) {
    return (err) => err instanceof HubError && err.status === 429 && err.reason === reason;
}
test("RO-04 analog: a peer ANSWER payload with an extra path-shaped field is dropped whole, not partially read", async () => {
    const env = await setupTestEnv();
    try {
        const enrolled = await env.enrollPeer(`ro04-${randomUUID()}`);
        const opened = await env.conversations.initiate({ peerId: enrolled.peerId, question: "what is 2 + 2?" });
        // A frame that smuggles a file-path-shaped field alongside the
        // legitimate `text` field. If the Hub ever read `path` off this
        // payload, this would be exactly the file-read side channel RO-04
        // worries about; instead the strict decoder must reject the whole
        // frame before any text is recorded.
        enrolled.peer.send({
            type: "ANSWER",
            conversationId: opened.conversationId,
            turnId: opened.turnId,
            payload: { text: "4", path: "/root/.ssh/id_rsa" },
        });
        await sleep(300);
        const messages = await queryMessages(env.postgres, { conversationId: opened.conversationId });
        assert.ok(!messages.some((m) => m.kind === "ANSWER"), "a payload with an extra field must be rejected whole, never partially recorded");
        // This was a silent per-frame drop, not a connection-level failure --
        // prove the connection is still alive and usable by sending the same
        // answer again without the extra field and seeing it land normally.
        enrolled.peer.send({
            type: "ANSWER",
            conversationId: opened.conversationId,
            turnId: opened.turnId,
            payload: { text: "4" },
        });
        await sleep(300);
        const messagesAfter = await queryMessages(env.postgres, { conversationId: opened.conversationId });
        assert.ok(messagesAfter.some((m) => m.kind === "ANSWER"), "a clean answer on the same still-open connection must still land");
    }
    finally {
        await env.teardown();
    }
});
test("RO-05 analog: a fabricated mutation-kind envelope is rejected at protocol.Validate and the connection is closed, never dispatched", async () => {
    const env = await setupTestEnv();
    try {
        const enrolled = await env.enrollPeer(`ro05-${randomUUID()}`);
        const pair = enrolled.peer.store.loadKeyPair();
        assert.ok(pair, "peer must have a persisted keypair after join()");
        // Opening this raw connection with the same identity evicts the
        // SimulatedPeer's own WSS connection (Registry.Register replaces by
        // peer id) -- harmless here, this sub-test needs nothing else from it.
        const raw = await connectRawPeer(env.hub.baseUrl, enrolled.peerId, pair.privateKey);
        try {
            // sendEnvelope()'s `type` parameter is still constrained to the
            // closed MessageKind union (Partial<Envelope> & {type: string}
            // resolves to MessageKind, not string, once intersected) -- sendRaw()
            // is the one escape hatch with no shape guard at all, needed here to
            // construct a genuinely unknown `type`.
            raw.sendRaw({
                version: 1,
                messageId: randomUUID(),
                timestamp: new Date().toISOString(),
                type: "DEPLOY_CODE",
                payload: { command: "rm -rf /", args: [] },
            });
            const closed = await raw.waitForClose(5000);
            assert.equal(closed.reason, "invalid envelope", "an unknown message type must fail protocol.Validate, not reach dispatch()");
        }
        finally {
            raw.close();
        }
        const auditRows = await queryAuditEvents(env.postgres, { actorId: enrolled.peerId });
        assert.ok(!auditRows.some((a) => a.decision === "allow"), "a fabricated mutation-kind frame must never produce an allow-decision audit row");
    }
    finally {
        await env.teardown();
    }
});
test("COST-01 a peer at its max-concurrent-turns cap gets 429/max_concurrent_turns on the next initiate", async () => {
    const env = await setupTestEnv({ hubExtraEnv: { HUB_PEER_MAX_CONCURRENT_TURNS: "1" } });
    try {
        const enrolled = await env.enrollPeer(`cost01-${randomUUID()}`);
        // The first initiate consumes the peer's sole in-flight-turn slot; the
        // slot is held until the turn later terminates -- Initiate only releases
        // it on a downstream failure, never on success (conversation/service.go).
        await env.conversations.initiate({
            peerId: enrolled.peerId,
            question: "first question, never answered, holds the slot open",
        });
        await assert.rejects(env.conversations.initiate({
            peerId: enrolled.peerId,
            question: "second question while the first is still open",
        }), isQuotaError("max_concurrent_turns"));
    }
    finally {
        await env.teardown();
    }
});
test("OPS-01 raw secrets never appear in Hub stdout/stderr", async () => {
    const env = await setupTestEnv();
    try {
        const enrolled = await env.enrollPeer(`ops01-${randomUUID()}`);
        const opened = await env.conversations.initiate({ peerId: enrolled.peerId, question: "ops-01 probe question" });
        enrolled.peer.send({
            type: "ANSWER",
            conversationId: opened.conversationId,
            turnId: opened.turnId,
            payload: { text: "ops-01 answer" },
        });
        await sleep(300);
        const invite = await env.commands.invite(`ops01-secondary-${randomUUID()}`);
        const output = env.hub.stdout() + env.hub.stderr();
        const secrets = [
            ["owner bearer token", env.owner.bearerToken],
            ["owner grant secret", env.owner.grantSecret],
            ["invite token", invite.token],
        ];
        for (const [label, secret] of secrets) {
            assert.ok(secret.length > 0, `${label} fixture must be non-empty for this assertion to be meaningful`);
            assert.ok(!output.includes(secret), `${label} must never appear verbatim in Hub stdout/stderr`);
        }
    }
    finally {
        await env.teardown();
    }
});
//# sourceMappingURL=40-ro-structural-cost.test.js.map