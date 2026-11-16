// Hub-only black-box coverage for docs/05-TESTING.md's clarification and
// delivery-reliability P0 cases (CLR-01/02/03, DEL-01/02/03/04), driven
// against a real Go Hub binary, real ephemeral Postgres, and the real
// @openclaw/superlink wire code (no mocks).
//
// REC-02 (docs/05-TESTING.md's receiver-side duplicate-question dedup/
// inference) is explicitly OUT of this harness's reach -- see
// tests/e2e/README.md. It describes the PEER's own agent-side dedup/
// inference layer deciding that a second, differently-worded question is
// "the same ask again" so it should not re-answer from scratch.
// SimulatedPeer has no such layer at all -- it is a thin wire client that
// mechanically answers whatever it is told to, not a reasoning agent, so
// there is nothing here to exercise that claim against.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestEnv, startHub, queryMessages, queryDeliveries, queryAuditEvents, sleep, waitUntil, } from "../harness/index.js";
import { connectRawPeer } from "./support/raw-ws-peer.js";
function meta(row) {
    return (row.metadata ?? {});
}
function textOf(env) {
    return env.payload?.["text"];
}
/** Polls `audit_events` (the only observable signal for a denied frame)
 * until `predicate` matches one of the filtered rows. */
async function waitForAuditEvent(pg, filter, predicate, timeoutMs = 5000) {
    let found;
    await waitUntil(async () => {
        found = predicate(await queryAuditEvents(pg, filter));
        return found !== undefined;
    }, { timeoutMs, intervalMs: 150, label: "matching audit event" });
    if (found === undefined)
        throw new Error("unreachable");
    return found;
}
/**
 * The Hub mints its own ID for a CLARIFICATION_REQUEST message -- it never
 * echoes back the client-generated WSS envelope's messageId (that id is only
 * used as the idempotency-dedup requestID). The real way an owner discovers
 * it is the same one `superlink_check`/`OwnerCommands.listMessages` exposes:
 * poll the conversation's message list until the request shows up, then use
 * its `id` as `clarificationMessageId`.
 */
async function waitForClarificationRequestId(commands, conversationId) {
    let id;
    await waitUntil(async () => {
        const resp = await commands.listMessages(conversationId);
        id = resp.messages.find((m) => m.kind === "CLARIFICATION_REQUEST")?.id;
        return id !== undefined;
    }, { timeoutMs: 5000, intervalMs: 150, label: "clarification request message" });
    if (id === undefined)
        throw new Error("unreachable");
    return id;
}
test("CLR-01 owner answers a peer's clarification request and the peer receives a correctly-linked response", async () => {
    const env = await setupTestEnv();
    try {
        const enrolled = await env.enrollPeer(`clr01-${randomUUID()}`);
        const opened = await env.conversations.initiate({ peerId: enrolled.peerId, question: "deploy which branch?" });
        enrolled.peer.sendClarificationRequest(opened.conversationId, opened.turnId, "staging or production?");
        // sendClarificationRequest is fire-and-forget over WSS -- discover the
        // Hub-assigned clarification message id (never the client's own
        // envelope messageId) the same way a real owner would.
        const clarificationId = await waitForClarificationRequestId(env.commands, opened.conversationId);
        const answer = "staging, please";
        await env.conversations.answerClarification({
            clarificationMessageId: clarificationId,
            conversationId: opened.conversationId,
            requestId: randomUUID(),
            answer,
        });
        const response = await enrolled.peer.waitForKind("CLARIFICATION_RESPONSE");
        assert.equal(response.replyTo, clarificationId);
        assert.equal(textOf(response), answer);
    }
    finally {
        await env.teardown();
    }
});
test("CLR-02 two peers' clarifications in flight at once are never cross-wired", async () => {
    const env = await setupTestEnv();
    try {
        const peerB = await env.enrollPeer(`clr02b-${randomUUID()}`);
        const peerC = await env.enrollPeer(`clr02c-${randomUUID()}`);
        const openedB = await env.conversations.initiate({ peerId: peerB.peerId, question: "question for B" });
        const openedC = await env.conversations.initiate({ peerId: peerC.peerId, question: "question for C" });
        peerB.peer.sendClarificationRequest(openedB.conversationId, openedB.turnId, "clarify for B?");
        peerC.peer.sendClarificationRequest(openedC.conversationId, openedC.turnId, "clarify for C?");
        // Both requests are fire-and-forget over WSS -- discover each Hub-assigned
        // clarification message id the same way a real owner would (see CLR-01).
        const clarIdB = await waitForClarificationRequestId(env.commands, openedB.conversationId);
        const clarIdC = await waitForClarificationRequestId(env.commands, openedC.conversationId);
        const answerB = "answer meant for B only";
        const answerC = "answer meant for C only";
        // Answer C first, then B -- if the Hub ever matched by conversation
        // order rather than the explicit clarificationMessageId/conversationId
        // pair, this ordering would be the one to expose it.
        await env.conversations.answerClarification({
            clarificationMessageId: clarIdC,
            conversationId: openedC.conversationId,
            requestId: randomUUID(),
            answer: answerC,
        });
        await env.conversations.answerClarification({
            clarificationMessageId: clarIdB,
            conversationId: openedB.conversationId,
            requestId: randomUUID(),
            answer: answerB,
        });
        const responseB = await peerB.peer.waitForKind("CLARIFICATION_RESPONSE");
        const responseC = await peerC.peer.waitForKind("CLARIFICATION_RESPONSE");
        assert.equal(responseB.replyTo, clarIdB);
        assert.equal(textOf(responseB), answerB);
        assert.equal(responseC.replyTo, clarIdC);
        assert.equal(textOf(responseC), answerC);
        // Neither peer has a second, misrouted response queued up behind it.
        await assert.rejects(peerB.peer.waitForKind("CLARIFICATION_RESPONSE", 500), /timed out/);
        await assert.rejects(peerC.peer.waitForKind("CLARIFICATION_RESPONSE", 500), /timed out/);
    }
    finally {
        await env.teardown();
    }
});
test("CLR-03 a conversation that has clarification-timeout-expired refuses a late ANSWER", async () => {
    const env = await setupTestEnv({ hubExtraEnv: { HUB_CLARIFICATION_TIMEOUT: "1200ms" } });
    try {
        const enrolled = await env.enrollPeer(`clr03-${randomUUID()}`);
        const opened = await env.conversations.initiate({ peerId: enrolled.peerId, question: "first question" });
        enrolled.peer.sendClarificationRequest(opened.conversationId, opened.turnId, "need more detail?");
        await waitForAuditEvent(env.postgres, { action: "conversation.clarification_request", actorId: enrolled.peerId, targetId: opened.conversationId }, (rows) => rows.find((r) => r.decision === "allow" && meta(r)["reason"] === undefined));
        // Clarification TTL (1200ms) plus a few expiry-sweep cycles (500ms, the
        // harness's fast-test default), with no owner answer to clear the wait
        // -- the conversation must expire via the clarification-timeout path,
        // not the regular idle-TTL path.
        await sleep(2500);
        enrolled.peer.sendAnswer(opened.conversationId, opened.turnId, "late answer after clarification timeout");
        const denied = await waitForAuditEvent(env.postgres, { action: "conversation.peer_answer", actorId: enrolled.peerId, targetId: opened.conversationId }, (rows) => rows.find((r) => r.decision === "deny"));
        // statusReason() maps ConversationExpired to this same reason string
        // regardless of which timeout (idle or clarification) triggered it --
        // see AUT-05 in 10-auth-acl.test.ts for the idle-TTL counterpart.
        assert.equal(meta(denied)["reason"], "conversation_expired");
    }
    finally {
        await env.teardown();
    }
});
test("DEL-01 a question raised while the peer is offline is durably queued and delivered on reconnect", async () => {
    const env = await setupTestEnv();
    try {
        const enrolled = await env.enrollPeer(`del01-${randomUUID()}`);
        enrolled.peer.disconnect();
        const opened = await env.conversations.initiate({ peerId: enrolled.peerId, question: "are you still there?" });
        await enrolled.peer.connect();
        const received = await enrolled.peer.waitForKind("QUESTION", 8000);
        assert.equal(received.conversationId, opened.conversationId);
        assert.equal(textOf(received), "are you still there?");
    }
    finally {
        await env.teardown();
    }
});
test("DEL-02 an unacked delivery redelivers at-least-once but persists exactly one logical message", async () => {
    const env = await setupTestEnv({ hubExtraEnv: { HUB_DELIVERY_ACK_TIMEOUT: "700ms" } });
    try {
        const enrolled = await env.enrollPeer(`del02-${randomUUID()}`, { autoAck: false });
        const opened = await env.conversations.initiate({ peerId: enrolled.peerId, question: "ack me if you can" });
        const first = await enrolled.peer.waitForKind("QUESTION", 8000);
        assert.equal(textOf(first), "ack me if you can");
        // Never acked -- the Hub's ack-timeout reclaim must redeliver the SAME
        // message a second time, over the SAME delivery row.
        const second = await enrolled.peer.waitForKind("QUESTION", 8000);
        assert.equal(second.messageId, first.messageId);
        const rows = await queryMessages(env.postgres, { conversationId: opened.conversationId, kind: "QUESTION" });
        assert.equal(rows.length, 1, "redelivery must never create a second logical message row");
        const deliveriesBeforeAck = await queryDeliveries(env.postgres, { messageId: first.messageId });
        assert.equal(deliveriesBeforeAck.length, 1, "redelivery must reuse the same delivery row, not fan out a new one");
        // attempt_count only increments when ReclaimStuckInFlight reschedules an
        // expired ack wait (or on a transport-error retry) -- the initial send
        // that put the row in flight does NOT bump it. One redelivery cycle
        // (first send at attempt_count=0, ack-timeout reclaim bumps it to 1,
        // second send happens at attempt_count=1) means >= 1 here, not >= 2.
        assert.ok((deliveriesBeforeAck[0]?.attemptCount ?? 0) >= 1);
        assert.notEqual(deliveriesBeforeAck[0]?.state, "acked");
        enrolled.peer.ack(first.messageId);
        await waitUntil(async () => {
            const rows2 = await queryDeliveries(env.postgres, { messageId: first.messageId });
            return rows2[0]?.state === "acked";
        }, { timeoutMs: 5000, intervalMs: 150, label: "delivery acked" });
        // No further redelivery once acked.
        await assert.rejects(enrolled.peer.waitForKind("QUESTION", 1500), /timed out/);
    }
    finally {
        await env.teardown();
    }
});
test("DEL-03 a delivery still pending across a Hub restart resumes dispatch against the same durable outbox", async () => {
    const env = await setupTestEnv();
    try {
        const enrolled = await env.enrollPeer(`del03-${randomUUID()}`);
        enrolled.peer.disconnect();
        const opened = await env.conversations.initiate({
            peerId: enrolled.peerId,
            question: "still queued after restart?",
        });
        await env.hub.stop();
        const newHub = await startHub({
            databaseUrl: env.postgres.connectionString,
            ownerId: env.owner.hubEnv.HUB_OWNER_ID,
            ownerApiTokenSha256: env.owner.hubEnv.HUB_OWNER_API_TOKEN_SHA256,
            ownerGrantSecret: env.owner.hubEnv.HUB_OWNER_GRANT_SECRET,
            ownerPublicKeyBase64Url: env.owner.hubEnv.HUB_OWNER_PUBLIC_KEY,
        });
        try {
            // Same identity, just pointed at the new process's port -- no
            // re-join/re-pairing call is made.
            enrolled.peer.hubBaseUrl = newHub.baseUrl;
            await enrolled.peer.connect();
            const received = await enrolled.peer.waitForKind("QUESTION", 8000);
            assert.equal(received.conversationId, opened.conversationId);
            assert.equal(textOf(received), "still queued after restart?");
            const rows = await queryMessages(env.postgres, { conversationId: opened.conversationId, kind: "QUESTION" });
            assert.equal(rows.length, 1);
        }
        finally {
            await newHub.stop();
        }
    }
    finally {
        await env.teardown();
    }
});
test("DEL-04 a peer that gets evicted and reconnects (modeling a tunnel bounce) keeps the same session, no re-pairing", async () => {
    const env = await setupTestEnv();
    try {
        const enrolled = await env.enrollPeer(`del04-${randomUUID()}`);
        const pair = enrolled.peer.store.loadKeyPair();
        assert.ok(pair, "join() must have persisted a key pair");
        // A second live connection authenticated as the SAME peerId evicts
        // (and closes) the SimulatedPeer's own live socket at the
        // registry-table level -- the same eviction mechanism the
        // per-turn-idempotency race test in 10-auth-acl.test.ts relies on.
        // This models an unclean tunnel bounce without needing a real ngrok
        // tunnel: the SimulatedPeer's own PeerConnection never called
        // stop()/disconnect(), so its onDisconnect() handler schedules a
        // reconnect with backoff and re-authenticates with the SAME
        // identity -- no new join()/pairing call is made anywhere here.
        const evictor = await connectRawPeer(env.hub.baseUrl, enrolled.peerId, pair.privateKey);
        evictor.close();
        const opened = await env.conversations.initiate({
            peerId: enrolled.peerId,
            question: "still you after the bounce?",
        });
        const received = await enrolled.peer.waitForKind("QUESTION", 8000);
        assert.equal(received.conversationId, opened.conversationId);
        assert.equal(textOf(received), "still you after the bounce?");
    }
    finally {
        await env.teardown();
    }
});
//# sourceMappingURL=30-clarification-delivery.test.js.map