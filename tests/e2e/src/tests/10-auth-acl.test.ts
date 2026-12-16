// Hub-only black-box coverage for docs/design/05-TESTING.md AUT-02..06, driven
// against a real Go Hub binary, real ephemeral Postgres, and the real
// @openclaw/superlink wire code (no mocks). AUT-01, AUT-07, and the "closed"
// sub-case of AUT-05 are out of this harness's reach -- see tests/e2e/README.md
// (owner-only tool-call gating lives at the plugin/agent layer, and
// `CloseConversation` has no REST/WSS route anywhere in the Hub to invoke).
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  setupTestEnv,
  queryAuditEvents,
  waitUntil,
  sleep,
  type EphemeralPostgres,
  type AuditEventRow,
} from "../harness/index.js";
import { connectRawPeer, attemptHandshakeWithStaleNonce } from "./support/raw-ws-peer.js";

function meta(row: AuditEventRow): Record<string, unknown> {
  return (row.metadata ?? {}) as Record<string, unknown>;
}

function isFreshAllow(row: AuditEventRow): boolean {
  return row.decision === "allow" && meta(row)["reason"] === undefined;
}

/** Polls `audit_events` (the only observable signal for a silently-dropped or
 * denied frame) until `predicate` matches one of the filtered rows. */
async function waitForAuditEvent(
  pg: EphemeralPostgres,
  filter: { action?: string; targetId?: string; actorId?: string },
  predicate: (rows: AuditEventRow[]) => AuditEventRow | undefined,
  timeoutMs = 5000,
): Promise<AuditEventRow> {
  let found: AuditEventRow | undefined;
  await waitUntil(
    async () => {
      found = predicate(await queryAuditEvents(pg, filter));
      return found !== undefined;
    },
    { timeoutMs, intervalMs: 150, label: "matching audit event" },
  );
  if (found === undefined) throw new Error("waitForAuditEvent: unreachable");
  return found;
}

test("auth & ACL enforcement (AUT-02/03/04)", async (t) => {
  const env = await setupTestEnv();
  try {
    await t.test(
      "AUT-02 a peer-sent QUESTION is denied at the Hub's ACL gate itself, not just by the TS client guard",
      async () => {
        const enrolled = await env.enrollPeer(`aut02-${randomUUID()}`);
        const pair = enrolled.peer.store.loadKeyPair();
        assert.ok(pair, "join() must have persisted a key pair");

        const raw = await connectRawPeer(env.hub.baseUrl, enrolled.peerId, pair.privateKey);
        try {
          raw.sendEnvelope({
            type: "QUESTION",
            conversationId: randomUUID(),
            payload: { text: "spoofed question from a peer" },
          });

          const denied = await waitForAuditEvent(
            env.postgres,
            { action: "conversation.peer_kind_denied", actorId: enrolled.peerId },
            (rows) => rows.find((r) => r.decision === "deny" && meta(r)["kind"] === "QUESTION"),
          );
          assert.equal(denied.targetId, null, "AuthorizePeerMessage audits with no target conversation");
          assert.equal(meta(denied)["reason"], "forbidden_peer_kind");

          // The ACL gate silently drops the forbidden frame -- it never
          // closes the socket over it.
          await assert.rejects(raw.waitForClose(500), /timed out/);
        } finally {
          raw.close();
        }
      },
    );

    await t.test(
      "AUT-03 an unsolicited CLARIFICATION_REQUEST against an already-completed turn is denied (no active turn)",
      async () => {
        const enrolled = await env.enrollPeer(`aut03-${randomUUID()}`);
        const opened = await env.conversations.initiate({ peerId: enrolled.peerId, question: "what is 2+2?" });

        enrolled.peer.sendAnswer(opened.conversationId, opened.turnId, "4");
        await waitForAuditEvent(
          env.postgres,
          { action: "conversation.peer_answer", actorId: enrolled.peerId, targetId: opened.conversationId },
          (rows) => rows.find(isFreshAllow),
        );

        // The turn is now Completed; reusing its id for a clarification must
        // hit activeTurnFor's no-active-turn deny, not the idempotent-replay
        // dedupe (which only applies to the SAME kind of message).
        enrolled.peer.sendClarificationRequest(opened.conversationId, opened.turnId, "wait, which 2+2?");
        const denied = await waitForAuditEvent(
          env.postgres,
          { action: "conversation.clarification_request", actorId: enrolled.peerId, targetId: opened.conversationId },
          (rows) => rows.find((r) => r.decision === "deny"),
        );
        assert.equal(meta(denied)["reason"], "no_active_turn");
        assert.equal(meta(denied)["turnId"], opened.turnId);
      },
    );

    await t.test("AUT-04 a peer can never act on a conversation that belongs to a different peer", async () => {
      const owner = await env.enrollPeer(`aut04-owner-${randomUUID()}`);
      const attacker = await env.enrollPeer(`aut04-attacker-${randomUUID()}`);
      const opened = await env.conversations.initiate({ peerId: owner.peerId, question: "owner-only question" });

      attacker.peer.sendAnswer(opened.conversationId, opened.turnId, "an attacker's forged answer");
      const denied = await waitForAuditEvent(
        env.postgres,
        { action: "conversation.peer_answer", actorId: attacker.peerId, targetId: opened.conversationId },
        (rows) => rows.find((r) => r.decision === "deny"),
      );
      assert.equal(meta(denied)["reason"], "wrong_peer");

      // The real owner's answer must still be accepted normally -- proving
      // the deny above was identity-specific, not a conversation-wide lock.
      owner.peer.sendAnswer(opened.conversationId, opened.turnId, "the real answer");
      await waitForAuditEvent(
        env.postgres,
        { action: "conversation.peer_answer", actorId: owner.peerId, targetId: opened.conversationId },
        (rows) => rows.find(isFreshAllow),
      );
    });
  } finally {
    await env.teardown();
  }
});

test("AUT-05 a conversation that has gone idle-expired refuses a late ANSWER", async () => {
  const env = await setupTestEnv({ hubExtraEnv: { HUB_CONVERSATION_IDLE_TTL: "1200ms" } });
  try {
    const enrolled = await env.enrollPeer(`aut05-${randomUUID()}`);
    const opened = await env.conversations.initiate({ peerId: enrolled.peerId, question: "first question" });

    // A real completed answer resets the idle clock via TouchActivity; from
    // here the conversation idles out purely from inactivity, isolated from
    // failStaleTurns (which only fires for turns stuck ACTIVE).
    enrolled.peer.sendAnswer(opened.conversationId, opened.turnId, "first answer");
    await waitForAuditEvent(
      env.postgres,
      { action: "conversation.peer_answer", actorId: enrolled.peerId, targetId: opened.conversationId },
      (rows) => rows.find(isFreshAllow),
    );

    // Idle TTL (1200ms) plus a few expiry-sweep cycles (500ms, the harness's
    // fast-test default), with no further activity to reset the idle clock.
    await sleep(2500);

    enrolled.peer.sendAnswer(opened.conversationId, opened.turnId, "late answer after expiry");
    const denied = await waitForAuditEvent(
      env.postgres,
      { action: "conversation.peer_answer", actorId: enrolled.peerId, targetId: opened.conversationId },
      (rows) => rows.find((r) => r.decision === "deny"),
    );
    assert.equal(meta(denied)["reason"], "conversation_expired");
  } finally {
    await env.teardown();
  }
});

test("AUT-06a a replayed (already-consumed) handshake nonce is rejected", async () => {
  const env = await setupTestEnv();
  try {
    const enrolled = await env.enrollPeer(`aut06a-${randomUUID()}`);
    const pair = enrolled.peer.store.loadKeyPair();
    assert.ok(pair, "join() must have persisted a key pair");

    const raw = await connectRawPeer(env.hub.baseUrl, enrolled.peerId, pair.privateKey);
    const staleNonce = raw.consumedNonce;
    raw.close();

    const closed = await attemptHandshakeWithStaleNonce(env.hub.baseUrl, enrolled.peerId, pair.privateKey, staleNonce);
    assert.equal(closed.code, 1008);
    assert.equal(closed.reason, "handshake failed");
  } finally {
    await env.teardown();
  }
});

test(
  "AUT-06b per-turn ANSWER idempotency: a genuine concurrent duplicate ANSWER never persists a second message",
  async () => {
    const env = await setupTestEnv();
    try {
      const enrolled = await env.enrollPeer(`aut06b-${randomUUID()}`);
      const pair = enrolled.peer.store.loadKeyPair();
      assert.ok(pair, "join() must have persisted a key pair");
      const opened = await env.conversations.initiate({ peerId: enrolled.peerId, question: "race me" });

      // Two live connections authenticated as the SAME peerId: the second's
      // registration evicts the first at the registry-table level, but
      // eviction only closes the old socket from the NEW connection's
      // goroutine -- it never cancels a dispatch already in flight on the
      // old connection's own readLoop goroutine. Firing both ANSWERs
      // back-to-back, without awaiting either, gives both a real chance to
      // reach RecordPeerAnswer concurrently and race on the same turn's
      // idempotent insert.
      const connA = await connectRawPeer(env.hub.baseUrl, enrolled.peerId, pair.privateKey);
      const connB = await connectRawPeer(env.hub.baseUrl, enrolled.peerId, pair.privateKey);
      try {
        connA.sendEnvelope({
          type: "ANSWER",
          conversationId: opened.conversationId,
          turnId: opened.turnId,
          payload: { text: "race answer A" },
        });
        connB.sendEnvelope({
          type: "ANSWER",
          conversationId: opened.conversationId,
          turnId: opened.turnId,
          payload: { text: "race answer B" },
        });

        // Whichever way the race resolves (the loser hits idempotent-replay
        // dedupe, or simply misses the now-completed turn's active window),
        // exactly one fresh ("" reason) allow is the invariant that must
        // always hold -- never zero, never two.
        await waitForAuditEvent(
          env.postgres,
          { action: "conversation.peer_answer", actorId: enrolled.peerId, targetId: opened.conversationId },
          (rows) => rows.find(isFreshAllow),
        );
        // Give the loser's outcome (whatever it is) time to land too before counting.
        await sleep(500);

        const rows = await queryAuditEvents(env.postgres, {
          action: "conversation.peer_answer",
          actorId: enrolled.peerId,
          targetId: opened.conversationId,
        });
        const freshAllows = rows.filter(isFreshAllow);
        assert.equal(freshAllows.length, 1, "exactly one ANSWER must ever be freshly persisted for a turn");
      } finally {
        connA.close();
        connB.close();
      }
    } finally {
      await env.teardown();
    }
  },
);
