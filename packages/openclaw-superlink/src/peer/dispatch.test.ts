import { test } from "node:test";
import assert from "node:assert/strict";
import type { Envelope } from "../protocol/envelope.js";
import type { NativeAdapter, NativeOutput } from "./native-adapter.js";
import type { PeerConnection } from "./wss-client.js";
import { createNativeAdapterDispatcher } from "./dispatch.js";

const envelopeDeps = { now: () => 1_700_000_000_000, newMessageId: () => "msg-out-1" };

function makeInbound(type: Envelope["type"], conversationId = "conv-1"): Envelope {
  const env: Envelope = {
    version: 1,
    messageId: "msg-in-1",
    type,
    timestamp: "2026-10-22T00:00:00Z",
  };
  if (type !== "ACK" && type !== "HEARTBEAT") env.conversationId = conversationId;
  return env;
}

function makeFakeConn(opts?: { sendThrows?: unknown }): {
  conn: PeerConnection;
  calls: Envelope[];
} {
  const calls: Envelope[] = [];
  const conn = {
    sendEnvelope(env: Envelope): void {
      if (opts?.sendThrows !== undefined) throw opts.sendThrows;
      calls.push(env);
    },
  } as unknown as PeerConnection;
  return { conn, calls };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("dispatches a QUESTION: calls adapter.handle then conn.sendEnvelope with the built envelope", async () => {
  const handled: Envelope[] = [];
  const adapter: NativeAdapter = {
    handle(inbound) {
      handled.push(inbound);
      const out: NativeOutput = { kind: "answer", conversationId: "conv-1", payload: { answer: "42" } };
      return out;
    },
  };
  const { conn, calls } = makeFakeConn();
  const dispatcher = createNativeAdapterDispatcher({ adapter, envelope: envelopeDeps });
  const inbound = makeInbound("QUESTION");

  const ret = dispatcher(inbound, conn);
  assert.equal(ret, undefined);
  await flush();

  assert.deepEqual(handled, [inbound]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, "ANSWER");
  assert.equal(calls[0]?.conversationId, "conv-1");
  assert.equal(calls[0]?.messageId, "msg-out-1");
});

test("dispatches a CLARIFICATION_RESPONSE the same way", async () => {
  const handled: Envelope[] = [];
  const adapter: NativeAdapter = {
    handle(inbound) {
      handled.push(inbound);
      const out: NativeOutput = { kind: "clarification_request", conversationId: "conv-1" };
      return out;
    },
  };
  const { conn, calls } = makeFakeConn();
  const dispatcher = createNativeAdapterDispatcher({ adapter, envelope: envelopeDeps });
  const inbound = makeInbound("CLARIFICATION_RESPONSE");

  dispatcher(inbound, conn);
  await flush();

  assert.deepEqual(handled, [inbound]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, "CLARIFICATION_REQUEST");
});

test("CONVERSATION_CLOSE is never dispatched to the adapter", async () => {
  let handleCalls = 0;
  const adapter: NativeAdapter = {
    handle() {
      handleCalls += 1;
      return { kind: "answer", conversationId: "conv-1" };
    },
  };
  const { conn, calls } = makeFakeConn();
  const dispatcher = createNativeAdapterDispatcher({ adapter, envelope: envelopeDeps });

  dispatcher(makeInbound("CONVERSATION_CLOSE"), conn);
  await flush();

  assert.equal(handleCalls, 0);
  assert.equal(calls.length, 0);
});

test("a peer-outbound-only kind (HEARTBEAT) is never dispatched to the adapter", async () => {
  let handleCalls = 0;
  const adapter: NativeAdapter = {
    handle() {
      handleCalls += 1;
      return { kind: "answer", conversationId: "conv-1" };
    },
  };
  const { conn, calls } = makeFakeConn();
  const dispatcher = createNativeAdapterDispatcher({ adapter, envelope: envelopeDeps });

  dispatcher(makeInbound("HEARTBEAT"), conn);
  await flush();

  assert.equal(handleCalls, 0);
  assert.equal(calls.length, 0);
});

test("an ANSWER inbound (peer-outbound-only kind) is never dispatched to the adapter", async () => {
  let handleCalls = 0;
  const adapter: NativeAdapter = {
    handle() {
      handleCalls += 1;
      return { kind: "answer", conversationId: "conv-1" };
    },
  };
  const { conn, calls } = makeFakeConn();
  const dispatcher = createNativeAdapterDispatcher({ adapter, envelope: envelopeDeps });

  dispatcher(makeInbound("ANSWER"), conn);
  await flush();

  assert.equal(handleCalls, 0);
  assert.equal(calls.length, 0);
});

test("adapter.handle rejecting: onDispatchError fires, and a failure ANSWER envelope is sent instead of silence", async () => {
  const rejection = new Error("boom-async");
  const adapter: NativeAdapter = {
    handle() {
      return Promise.reject(rejection);
    },
  };
  const { conn, calls } = makeFakeConn();
  const errors: Array<{ err: unknown; inbound: Envelope }> = [];
  const dispatcher = createNativeAdapterDispatcher({
    adapter,
    envelope: envelopeDeps,
    onDispatchError: (err, inbound) => errors.push({ err, inbound }),
  });
  const inbound = makeInbound("QUESTION");

  const ret = dispatcher(inbound, conn);
  assert.equal(ret, undefined);
  await flush();

  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.err, rejection);
  assert.equal(errors[0]?.inbound, inbound);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, "ANSWER");
  assert.equal(calls[0]?.conversationId, "conv-1");
  assert.equal(calls[0]?.replyTo, "msg-in-1");
  assert.match((calls[0]?.payload as { text: string }).text, /boom-async/);
});

test("adapter.handle throwing synchronously: same assertions as the async-reject case", async () => {
  const thrown = new Error("boom-sync");
  const adapter: NativeAdapter = {
    handle() {
      throw thrown;
    },
  };
  const { conn, calls } = makeFakeConn();
  const errors: unknown[] = [];
  const dispatcher = createNativeAdapterDispatcher({
    adapter,
    envelope: envelopeDeps,
    onDispatchError: (err) => errors.push(err),
  });

  const ret = dispatcher(makeInbound("QUESTION"), conn);
  assert.equal(ret, undefined);
  await flush();

  assert.deepEqual(errors, [thrown]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, "ANSWER");
  assert.match((calls[0]?.payload as { text: string }).text, /boom-sync/);
});

test("adapter output rejected by buildPeerEnvelope (missing conversationId): onDispatchError fires, and a failure ANSWER using the inbound's conversationId is still sent", async () => {
  const adapter: NativeAdapter = {
    handle() {
      return { kind: "answer", conversationId: "" } as NativeOutput;
    },
  };
  const { conn, calls } = makeFakeConn();
  const errors: unknown[] = [];
  const dispatcher = createNativeAdapterDispatcher({
    adapter,
    envelope: envelopeDeps,
    onDispatchError: (err) => errors.push(err),
  });

  dispatcher(makeInbound("QUESTION"), conn);
  await flush();

  assert.equal(errors.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, "ANSWER");
  assert.equal(calls[0]?.conversationId, "conv-1");
});

test("adapter output with an unsupported kind is rejected by buildPeerEnvelope, and a failure ANSWER is still sent", async () => {
  const adapter: NativeAdapter = {
    handle() {
      return { kind: "bogus", conversationId: "conv-1" } as unknown as NativeOutput;
    },
  };
  const { conn, calls } = makeFakeConn();
  const errors: unknown[] = [];
  const dispatcher = createNativeAdapterDispatcher({
    adapter,
    envelope: envelopeDeps,
    onDispatchError: (err) => errors.push(err),
  });

  dispatcher(makeInbound("QUESTION"), conn);
  await flush();

  assert.equal(errors.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, "ANSWER");
});

test("adapter output rejected by buildPeerEnvelope, AND the inbound itself has no conversationId (ACK/HEARTBEAT-shaped): no failure envelope can be built, so none is sent", async () => {
  const adapter: NativeAdapter = {
    handle() {
      return { kind: "bogus", conversationId: "conv-1" } as unknown as NativeOutput;
    },
  };
  const { conn, calls } = makeFakeConn();
  const errors: unknown[] = [];
  const dispatcher = createNativeAdapterDispatcher({
    adapter,
    envelope: envelopeDeps,
    onDispatchError: (err) => errors.push(err),
  });
  // QUESTION with no conversationId: makeInbound only omits it for ACK/HEARTBEAT,
  // so build it directly here to exercise the fully-unaddressable case.
  const inbound: Envelope = {
    version: 1,
    messageId: "msg-in-1",
    type: "QUESTION",
    timestamp: "2026-10-22T00:00:00Z",
  };

  dispatcher(inbound, conn);
  await flush();

  assert.equal(errors.length, 1);
  assert.equal(calls.length, 0);
});

test("conn.sendEnvelope throwing (socket not open): onDispatchError fires with that error, onDispatched never called", async () => {
  const sendErr = new Error("peer connection is not open");
  const adapter: NativeAdapter = {
    handle() {
      return { kind: "answer", conversationId: "conv-1" };
    },
  };
  const { conn } = makeFakeConn({ sendThrows: sendErr });
  const errors: unknown[] = [];
  let dispatchedCalls = 0;
  const dispatcher = createNativeAdapterDispatcher({
    adapter,
    envelope: envelopeDeps,
    onDispatchError: (err) => errors.push(err),
    onDispatched: () => {
      dispatchedCalls += 1;
    },
  });

  dispatcher(makeInbound("QUESTION"), conn);
  await flush();

  assert.deepEqual(errors, [sendErr]);
  assert.equal(dispatchedCalls, 0);
});

test("full success path: onDispatched is called exactly once with the correct outbound/inbound pair", async () => {
  const adapter: NativeAdapter = {
    handle() {
      return { kind: "answer", conversationId: "conv-1", payload: { answer: "42" } };
    },
  };
  const { conn, calls } = makeFakeConn();
  const dispatchedPairs: Array<{ outbound: Envelope; inbound: Envelope }> = [];
  const dispatcher = createNativeAdapterDispatcher({
    adapter,
    envelope: envelopeDeps,
    onDispatched: (outbound, inbound) => dispatchedPairs.push({ outbound, inbound }),
  });
  const inbound = makeInbound("QUESTION");

  dispatcher(inbound, conn);
  await flush();

  assert.equal(dispatchedPairs.length, 1);
  assert.equal(dispatchedPairs[0]?.inbound, inbound);
  assert.equal(dispatchedPairs[0]?.outbound, calls[0]);
});

test("a throwing onDispatchError (adapter-rejection path) is swallowed: no unhandled rejection, failure envelope is still sent", async () => {
  const rejection = new Error("boom-async");
  const adapter: NativeAdapter = {
    handle() {
      return Promise.reject(rejection);
    },
  };
  const { conn, calls } = makeFakeConn();
  const dispatcher = createNativeAdapterDispatcher({
    adapter,
    envelope: envelopeDeps,
    onDispatchError: () => {
      throw new Error("buggy onDispatchError");
    },
  });

  dispatcher(makeInbound("QUESTION"), conn);
  await flush();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, "ANSWER");
});

test("a throwing onDispatched (full-success path) is swallowed: no unhandled rejection", async () => {
  const adapter: NativeAdapter = {
    handle() {
      return { kind: "answer", conversationId: "conv-1", payload: { answer: "42" } };
    },
  };
  const { conn, calls } = makeFakeConn();
  const dispatcher = createNativeAdapterDispatcher({
    adapter,
    envelope: envelopeDeps,
    onDispatched: () => {
      throw new Error("buggy onDispatched");
    },
  });

  dispatcher(makeInbound("QUESTION"), conn);
  await flush();

  assert.equal(calls.length, 1);
});

test("createNativeAdapterDispatcher(...)(env, conn) returns undefined synchronously, never a Promise", () => {
  const adapter: NativeAdapter = {
    handle() {
      return { kind: "answer", conversationId: "conv-1" };
    },
  };
  const { conn } = makeFakeConn();
  const dispatcher = createNativeAdapterDispatcher({ adapter, envelope: envelopeDeps });

  const ret: unknown = dispatcher(makeInbound("QUESTION"), conn);
  assert.equal(ret, undefined);
  assert.equal(Object.prototype.toString.call(ret), "[object Undefined]");
});
