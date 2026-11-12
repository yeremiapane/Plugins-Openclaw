import { test } from "node:test";
import assert from "node:assert/strict";
import type { Envelope } from "../protocol/envelope.js";
import type { AttachmentRef } from "../protocol/attachment.js";
import { InMemoryAttachStore } from "./attach-store.js";
import {
  InMemoryNativeAdapter,
  buildPeerEnvelope,
  type NativeOutput,
} from "./native-adapter.js";

const deps = { now: () => 1_700_000_000_000, newMessageId: () => "msg-1" };

const REF: AttachmentRef = { mimeType: "text/plain", name: "a.txt", sizeBytes: 3, sha256: "0".repeat(64), data: "YWJj" };

test("buildPeerEnvelope maps an answer to a valid ANSWER envelope", () => {
  const out: NativeOutput = {
    kind: "answer",
    conversationId: "conv-1",
    replyTo: "q-9",
    turnId: "t-2",
    payload: { answer: "42" },
  };
  const env = buildPeerEnvelope(out, deps);
  assert.equal(env.type, "ANSWER");
  assert.equal(env.conversationId, "conv-1");
  assert.equal(env.replyTo, "q-9");
  assert.equal(env.turnId, "t-2");
  assert.equal(env.messageId, "msg-1");
  assert.deepEqual(env.payload, { answer: "42" });
});

test("buildPeerEnvelope maps a clarification_request to CLARIFICATION_REQUEST", () => {
  const env = buildPeerEnvelope({ kind: "clarification_request", conversationId: "c" }, deps);
  assert.equal(env.type, "CLARIFICATION_REQUEST");
});

test("buildPeerEnvelope rejects a non-ANSWER/CLARIFICATION kind (fail-closed)", () => {
  for (const kind of ["tool_execute", "question", "new_conversation", ""]) {
    assert.throws(
      () => buildPeerEnvelope({ kind: kind as NativeOutput["kind"], conversationId: "c" }, deps),
      /unsupported kind/,
    );
  }
});

test("buildPeerEnvelope requires a conversationId (conversation-bound)", () => {
  assert.throws(() => buildPeerEnvelope({ kind: "answer", conversationId: "" }, deps), /conversationId/);
});

test("InMemoryNativeAdapter echoes an inbound question into a valid ANSWER", () => {
  const inbound: Envelope = {
    version: 1,
    messageId: "q-1",
    type: "QUESTION",
    conversationId: "conv-7",
    timestamp: "2026-10-22T00:00:00Z",
    payload: { text: "ping?" },
  };
  const out = new InMemoryNativeAdapter().handle(inbound);
  const env = buildPeerEnvelope(out, deps);
  assert.equal(env.type, "ANSWER");
  assert.equal(env.conversationId, "conv-7");
  assert.equal(env.replyTo, "q-1");
  assert.equal((env.payload?.["text"] as string).includes("ping?"), true);
});


test("buildPeerEnvelope attaches staged attachments to an ANSWER and clears the store", () => {
  const attachStore = new InMemoryAttachStore();
  attachStore.add("conv-1", "t-2", REF);
  const out: NativeOutput = { kind: "answer", conversationId: "conv-1", turnId: "t-2", payload: { text: "hi" } };
  const env = buildPeerEnvelope(out, { ...deps, attachStore });
  assert.deepEqual(env.payload?.["attachments"], [REF]);
  assert.equal(env.payload?.["text"], "hi");
  assert.deepEqual(attachStore.list("conv-1", "t-2"), []);
});

test("buildPeerEnvelope with an attachStore but no staged attachments leaves payload untouched", () => {
  const attachStore = new InMemoryAttachStore();
  const out: NativeOutput = { kind: "answer", conversationId: "conv-1", turnId: "t-2", payload: { text: "hi" } };
  const env = buildPeerEnvelope(out, { ...deps, attachStore });
  assert.deepEqual(env.payload, { text: "hi" });
  assert.equal("attachments" in (env.payload ?? {}), false);
});

test("buildPeerEnvelope never attaches staged attachments to a CLARIFICATION_REQUEST", () => {
  const attachStore = new InMemoryAttachStore();
  attachStore.add("conv-1", "t-2", REF);
  const out: NativeOutput = { kind: "clarification_request", conversationId: "conv-1", turnId: "t-2" };
  const env = buildPeerEnvelope(out, { ...deps, attachStore });
  assert.equal(env.payload, undefined);
  assert.deepEqual(attachStore.list("conv-1", "t-2"), [REF]);
});

test("buildPeerEnvelope does not look up attachments for an ANSWER without a turnId", () => {
  const attachStore = new InMemoryAttachStore();
  attachStore.add("conv-1", "t-2", REF);
  const out: NativeOutput = { kind: "answer", conversationId: "conv-1", payload: { text: "hi" } };
  const env = buildPeerEnvelope(out, { ...deps, attachStore });
  assert.equal("attachments" in (env.payload ?? {}), false);
  assert.deepEqual(attachStore.list("conv-1", "t-2"), [REF]);
});

test("buildPeerEnvelope without an attachStore is byte-identical to today (no attachments key, nothing read)", () => {
  const out: NativeOutput = { kind: "answer", conversationId: "conv-1", turnId: "t-2", payload: { text: "hi" } };
  const env = buildPeerEnvelope(out, deps);
  assert.deepEqual(env.payload, { text: "hi" });
});
