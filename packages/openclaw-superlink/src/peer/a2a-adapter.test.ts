import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Envelope } from "../protocol/envelope.js";
import {
  A2aNativeAdapter,
  A2aAdapterError,
  staticBearer,
  type FetchLike,
  type AttachmentDownloader,
} from "./a2a-adapter.js";
import { InMemoryA2aContextStore } from "./a2a-context-store.js";
import type { AttachmentSink } from "./attachment-sink.js";

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: {
    jsonrpc: string;
    id: string;
    method: string;
    params: { message: Record<string, unknown> };
  };
}

interface ScriptedResponse {
  status: number;
  body: unknown;
}

function scriptedFetch(responses: ScriptedResponse[]): { fetch: FetchLike; seen: Captured[] } {
  const seen: Captured[] = [];
  let i = 0;
  const fetch: FetchLike = async (url, init) => {
    const headers = init.headers as Record<string, string>;
    const body = JSON.parse(init.body as string) as Captured["body"];
    seen.push({ url, headers, body });
    const next = responses[Math.min(i, responses.length - 1)]!;
    i += 1;
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, seen };
}

function counterNewId(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function spySink(): {
  sink: AttachmentSink;
  writes: Array<{ conversationId: string; name: string | undefined; mimeType: string; bytes: Uint8Array }>;
} {
  const writes: Array<{ conversationId: string; name: string | undefined; mimeType: string; bytes: Uint8Array }> = [];
  const sink: AttachmentSink = {
    async write(conversationId, name, mimeType, bytes) {
      writes.push({ conversationId, name, mimeType, bytes });
      return { path: `/workspace/attachments/${conversationId}/${name ?? "generated.bin"}` };
    },
  };
  return { sink, writes };
}

function spyDownloader(byId: Record<string, { bytes: Uint8Array; mimeType: string; sizeBytes: number }>): {
  downloader: AttachmentDownloader;
  calls: string[];
} {
  const calls: string[] = [];
  const downloader: AttachmentDownloader = {
    async downloadAttachment(id: string) {
      calls.push(id);
      const v = byId[id];
      if (!v) throw new Error(`spyDownloader: no fixture for id ${id}`);
      return v;
    },
  };
  return { downloader, calls };
}

function inboundQuestion(conversationId: string, question: string, messageId = "q-1"): Envelope {
  return {
    version: 1,
    messageId,
    type: "QUESTION",
    conversationId,
    timestamp: "2026-11-06T00:00:00Z",
    payload: { text: question },
  };
}

const BASE = "http://127.0.0.1:4000";
const BEARER = "peer-shared-secret-token";

function completedTask(opts: { contextId: string; answer: string }) {
  return {
    jsonrpc: "2.0",
    id: "r-1",
    result: {
      task: {
        id: "t-1",
        contextId: opts.contextId,
        status: { state: "TASK_STATE_COMPLETED", timestamp: "2026-11-06T00:00:01Z" },
        artifacts: [{ artifactId: "a-1", parts: [{ text: opts.answer }] }],
      },
    },
  };
}

test("maps a TASK_STATE_COMPLETED response to an answer and persists the contextId", async () => {
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: "42" }) }]);
  const contextStore = new InMemoryA2aContextStore();
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore,
    fetch,
    newId: counterNewId("id"),
  });

  const out = await adapter.handle(inboundQuestion("conv-1", "what is the answer?"));

  assert.equal(out.kind, "answer");
  assert.equal(out.conversationId, "conv-1");
  assert.equal(out.replyTo, "q-1");
  assert.deepEqual(out.payload, { text: "42" });
  assert.equal(contextStore.get("conv-1"), "ctx-1");

  const call = seen[0]!;
  assert.equal(call.url, `${BASE}/a2a/v1`);
  assert.equal(call.headers["authorization"], `Bearer ${BEARER}`);
  assert.equal(call.body.jsonrpc, "2.0");
  assert.equal(call.body.method, "SendMessage");
  assert.equal(call.body.params.message["role"], "ROLE_USER");
  assert.deepEqual(call.body.params.message["parts"], [
    { text: "what is the answer?\n\n[superlink-context conversationId=conv-1]" },
  ]);
  assert.equal("taskId" in call.body.params.message, false);
  assert.equal("contextId" in call.body.params.message, false);
});

test("continues an existing conversation by sending the persisted contextId", async () => {
  const contextStore = new InMemoryA2aContextStore();
  contextStore.set("conv-1", "ctx-prior");
  const { fetch, seen } = scriptedFetch([
    { status: 200, body: completedTask({ contextId: "ctx-prior", answer: "follow-up answer" }) },
  ]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore,
    fetch,
    newId: counterNewId("id"),
  });

  const out = await adapter.handle(inboundQuestion("conv-1", "and then?", "q-2"));

  assert.equal(out.kind, "answer");
  assert.deepEqual(out.payload, { text: "follow-up answer" });
  assert.equal(seen[0]!.body.params.message["contextId"], "ctx-prior");
  assert.equal(contextStore.get("conv-1"), "ctx-prior");
});

test("a TASK_STATE_REJECTED outcome throws rather than fabricating a clarification_request", async () => {
  const { fetch } = scriptedFetch([
    {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: "r-1",
        result: {
          task: {
            id: "t-1",
            contextId: "ctx-1",
            status: {
              state: "TASK_STATE_REJECTED",
              timestamp: "2026-11-06T00:00:01Z",
              message: { parts: [{ text: "A2A peer was blocked by channel ingress policy" }] },
            },
          },
        },
      },
    },
  ]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
  });

  await assert.rejects(
    () => adapter.handle(inboundQuestion("conv-1", "do something risky")),
    (e: unknown) => e instanceof A2aAdapterError && /rejected: A2A peer was blocked/.test(e.message),
  );
});

test("a TASK_STATE_FAILED outcome throws a secret-free A2aAdapterError", async () => {
  const { fetch } = scriptedFetch([
    {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: "r-1",
        result: {
          task: {
            id: "t-1",
            contextId: "ctx-1",
            status: {
              state: "TASK_STATE_FAILED",
              timestamp: "2026-11-06T00:00:01Z",
              message: { parts: [{ text: "Agent run failed" }] },
            },
          },
        },
      },
    },
  ]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
  });

  await assert.rejects(
    () => adapter.handle(inboundQuestion("conv-1", "q")),
    (e: unknown) => {
      assert.ok(e instanceof A2aAdapterError);
      assert.match(e.message, /A2A task failed: Agent run failed/);
      assert.ok(!e.message.includes(BEARER));
      return true;
    },
  );
});

test("degraded continuity: a persisted contextId that the Gateway errors on is retried fresh, never silently merged", async () => {
  const contextStore = new InMemoryA2aContextStore();
  contextStore.set("conv-1", "ctx-stale");
  const { fetch, seen } = scriptedFetch([
    { status: 200, body: { jsonrpc: "2.0", id: "r-1", error: { code: -32000, message: "context no longer valid" } } },
    { status: 200, body: completedTask({ contextId: "ctx-fresh", answer: "fresh answer" }) },
  ]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore,
    fetch,
  });

  const out = await adapter.handle(inboundQuestion("conv-1", "still there?"));

  assert.equal(out.kind, "answer");
  assert.deepEqual(out.payload, { text: "fresh answer" });
  assert.equal(seen[0]!.body.params.message["contextId"], "ctx-stale");
  assert.equal("contextId" in seen[1]!.body.params.message, false);
  assert.equal(contextStore.get("conv-1"), "ctx-fresh");
});

test("an error on a FIRST-ever call (no persisted context) throws immediately without a retry", async () => {
  const { fetch, seen } = scriptedFetch([
    { status: 200, body: { jsonrpc: "2.0", id: "r-1", error: { code: -32602, message: "Invalid params" } } },
  ]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
  });

  await assert.rejects(() => adapter.handle(inboundQuestion("conv-1", "q")), A2aAdapterError);
  assert.equal(seen.length, 1, "must not retry when there was no prior context to drop");
});

test("an HTTP-level failure maps to a secret-free A2aAdapterError", async () => {
  const fetch: FetchLike = async () => new Response("", { status: 401 });
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
  });

  await assert.rejects(
    () => adapter.handle(inboundQuestion("conv-1", "q")),
    (e: unknown) => {
      assert.ok(e instanceof A2aAdapterError);
      assert.match(e.message, /HTTP 401/);
      assert.ok(!e.message.includes(BEARER));
      return true;
    },
  );
});

test("a transport failure maps to a secret-free A2aAdapterError (no real network)", async () => {
  const fetch: FetchLike = async () => {
    throw new Error("ECONNREFUSED 127.0.0.1:4000");
  };
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
  });

  await assert.rejects(
    () => adapter.handle(inboundQuestion("conv-1", "q")),
    (e: unknown) => {
      assert.ok(e instanceof A2aAdapterError);
      assert.ok(!e.message.includes("4000") || e.message.includes("transport error"));
      assert.ok(!e.message.includes(BEARER));
      return true;
    },
  );
});

test("refuses to answer an inbound envelope without a conversationId (never initiates)", async () => {
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "x", answer: "y" }) }]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
  });
  const inbound: Envelope = {
    version: 1,
    messageId: "m-1",
    type: "HEARTBEAT",
    timestamp: "2026-11-06T00:00:00Z",
  };

  await assert.rejects(() => adapter.handle(inbound), /conversationId/);
  assert.equal(seen.length, 0, "must not call the Gateway at all without a conversationId");
});

test("when inbound carries a turnId, the context marker includes it so main can echo it back into superlink_attach", async () => {
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: "ok" }) }]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
  });
  const inbound: Envelope = {
    version: 1,
    messageId: "q-1",
    type: "QUESTION",
    conversationId: "conv-1",
    turnId: "turn-7",
    timestamp: "2026-11-06T00:00:00Z",
    payload: { text: "draw a cat" },
  };

  await adapter.handle(inbound);

  const sentText = (seen[0]!.body.params.message["parts"] as Array<{ text: string }>)[0]!.text;
  assert.equal(sentText, "draw a cat\n\n[superlink-context conversationId=conv-1 turnId=turn-7]");
});

test("only the inbound payload.text text is forwarded; no other inbound field shapes the request", async () => {
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: "ok" }) }]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
  });
  const inbound: Envelope = {
    version: 1,
    messageId: "q-1",
    type: "QUESTION",
    conversationId: "conv-1",
    timestamp: "2026-11-06T00:00:00Z",
    payload: {
      text: "real question",
      taskId: "sneaky-task-id",
      contextId: "sneaky-context-id",
      role: "ROLE_AGENT",
    },
  };

  await adapter.handle(inbound);

  const sentMessage = seen[0]!.body.params.message;
  assert.deepEqual(sentMessage["parts"], [
    { text: "real question\n\n[superlink-context conversationId=conv-1]" },
  ]);
  assert.equal(sentMessage["role"], "ROLE_USER");
  assert.equal("taskId" in sentMessage, false);
  assert.equal("contextId" in sentMessage, false);
});

test("a message with no attachments field never touches either attachment dependency", async () => {
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: "42" }) }]);
  const { sink, writes } = spySink();
  const { downloader, calls } = spyDownloader({});
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
    newId: counterNewId("id"),
    attachmentSink: sink,
    attachmentDownloader: downloader,
  });

  const out = await adapter.handle(inboundQuestion("conv-1", "what is the answer?"));

  assert.equal(out.kind, "answer");
  assert.deepEqual(out.payload, { text: "42" });
  assert.deepEqual(seen[0]!.body.params.message["parts"], [
    { text: "what is the answer?\n\n[superlink-context conversationId=conv-1]" },
  ]);
  assert.equal(writes.length, 0);
  assert.equal(calls.length, 0);
});

test("inline attachment is decoded, verified, written, and a text pointer is appended to the forwarded message", async () => {
  const fileBytes = new TextEncoder().encode("file contents");
  const sha256 = sha256Hex(fileBytes);
  const inbound: Envelope = {
    version: 1,
    messageId: "q-1",
    type: "QUESTION",
    conversationId: "conv-1",
    timestamp: "2026-11-06T00:00:00Z",
    payload: {
      text: "see attached",
      attachments: [
        {
          mimeType: "text/plain",
          name: "notes.txt",
          sizeBytes: fileBytes.length,
          sha256,
          data: Buffer.from(fileBytes).toString("base64"),
        },
      ],
    },
  };
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: "ok" }) }]);
  const { sink, writes } = spySink();
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
    attachmentSink: sink,
  });

  await adapter.handle(inbound);

  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.conversationId, "conv-1");
  assert.equal(writes[0]!.name, "notes.txt");
  assert.equal(writes[0]!.mimeType, "text/plain");
  assert.deepEqual(writes[0]!.bytes, Buffer.from(fileBytes));

  const sentText = (seen[0]!.body.params.message["parts"] as Array<{ text: string }>)[0]!.text;
  assert.equal(
    sentText,
    `see attached\n\npath=/workspace/attachments/conv-1/notes.txt name=notes.txt mime=text/plain sha256=${sha256}\n\n[superlink-context conversationId=conv-1]`,
  );
});

test("by-reference attachment triggers a downloadAttachment call and follows the same verify+write+pointer flow", async () => {
  const fileBytes = new TextEncoder().encode("downloaded contents");
  const sha256 = sha256Hex(fileBytes);
  const inbound: Envelope = {
    version: 1,
    messageId: "q-1",
    type: "QUESTION",
    conversationId: "conv-1",
    timestamp: "2026-11-06T00:00:00Z",
    payload: {
      text: "see attached",
      attachments: [{ id: "att-1", mimeType: "application/pdf", sizeBytes: fileBytes.length, sha256 }],
    },
  };
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: "ok" }) }]);
  const { sink, writes } = spySink();
  const { downloader, calls } = spyDownloader({
    "att-1": { bytes: fileBytes, mimeType: "application/pdf", sizeBytes: fileBytes.length },
  });
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
    attachmentSink: sink,
    attachmentDownloader: downloader,
  });

  await adapter.handle(inbound);

  assert.deepEqual(calls, ["att-1"]);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0]!.bytes, fileBytes);
  assert.equal(writes[0]!.name, undefined);

  const sentText = (seen[0]!.body.params.message["parts"] as Array<{ text: string }>)[0]!.text;
  assert.equal(
    sentText,
    `see attached\n\npath=/workspace/attachments/conv-1/generated.bin name=generated.bin mime=application/pdf sha256=${sha256}\n\n[superlink-context conversationId=conv-1]`,
  );
});

test("sha256 mismatch on an INLINE attachment is rejected before any disk write", async () => {
  const fileBytes = new TextEncoder().encode("file contents");
  const wrongSha256 = sha256Hex(new TextEncoder().encode("different contents"));
  const inbound: Envelope = {
    version: 1,
    messageId: "q-1",
    type: "QUESTION",
    conversationId: "conv-1",
    timestamp: "2026-11-06T00:00:00Z",
    payload: {
      text: "see attached",
      attachments: [
        {
          mimeType: "text/plain",
          name: "notes.txt",
          sizeBytes: fileBytes.length,
          sha256: wrongSha256,
          data: Buffer.from(fileBytes).toString("base64"),
        },
      ],
    },
  };
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: "ok" }) }]);
  const { sink, writes } = spySink();
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
    attachmentSink: sink,
  });

  await assert.rejects(
    () => adapter.handle(inbound),
    (e: unknown) => e instanceof A2aAdapterError && /sha256 mismatch/.test(e.message),
  );
  assert.equal(writes.length, 0, "must never write unverified bytes");
  assert.equal(seen.length, 0, "must reject the whole inbound message, never send a partial/text-only answer");
});

test("sha256 mismatch on a BY-REFERENCE (downloaded) attachment is also rejected before any disk write", async () => {
  const fileBytes = new TextEncoder().encode("downloaded contents");
  const wrongSha256 = sha256Hex(new TextEncoder().encode("something else entirely"));
  const inbound: Envelope = {
    version: 1,
    messageId: "q-1",
    type: "QUESTION",
    conversationId: "conv-1",
    timestamp: "2026-11-06T00:00:00Z",
    payload: {
      text: "see attached",
      attachments: [{ id: "att-1", mimeType: "application/pdf", sizeBytes: fileBytes.length, sha256: wrongSha256 }],
    },
  };
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: "ok" }) }]);
  const { sink, writes } = spySink();
  const { downloader, calls } = spyDownloader({
    "att-1": { bytes: fileBytes, mimeType: "application/pdf", sizeBytes: fileBytes.length },
  });
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
    attachmentSink: sink,
    attachmentDownloader: downloader,
  });

  await assert.rejects(
    () => adapter.handle(inbound),
    (e: unknown) => e instanceof A2aAdapterError && /sha256 mismatch/.test(e.message),
  );
  assert.deepEqual(calls, ["att-1"], "the download still happens; verification is the gate, not the download itself");
  assert.equal(writes.length, 0, "must never write unverified bytes");
  assert.equal(seen.length, 0, "must reject the whole inbound message");
});

test("an attachment present with no AttachmentSink configured is rejected fail-closed, not silently dropped", async () => {
  const fileBytes = new TextEncoder().encode("file contents");
  const sha256 = sha256Hex(fileBytes);
  const inbound: Envelope = {
    version: 1,
    messageId: "q-1",
    type: "QUESTION",
    conversationId: "conv-1",
    timestamp: "2026-11-06T00:00:00Z",
    payload: {
      text: "see attached",
      attachments: [
        { mimeType: "text/plain", name: "a.txt", sizeBytes: fileBytes.length, sha256, data: Buffer.from(fileBytes).toString("base64") },
      ],
    },
  };
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: "ok" }) }]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
  });

  await assert.rejects(() => adapter.handle(inbound), A2aAdapterError);
  assert.equal(seen.length, 0);
});

function workingTask(taskId: string) {
  return {
    jsonrpc: "2.0",
    id: "r-1",
    result: {
      task: {
        id: taskId,
        status: { state: "TASK_STATE_WORKING", timestamp: "2026-11-06T00:00:01Z" },
      },
    },
  };
}

// GetTask's result IS the task itself, unlike SendMessage's result: { task: ... }.
function getTaskCompleted(opts: { taskId: string; contextId: string; answer: string }) {
  return {
    jsonrpc: "2.0",
    id: "r-2",
    result: {
      id: opts.taskId,
      contextId: opts.contextId,
      status: { state: "TASK_STATE_COMPLETED", timestamp: "2026-11-06T00:00:02Z" },
      artifacts: [{ artifactId: "a-1", parts: [{ text: opts.answer }] }],
    },
  };
}

function getTaskWorking(taskId: string) {
  return {
    jsonrpc: "2.0",
    id: "r-2",
    result: {
      id: taskId,
      status: { state: "TASK_STATE_WORKING", timestamp: "2026-11-06T00:00:02Z" },
    },
  };
}

test("submit always asks the Gateway to return immediately, since the server-side HTTP timeout is lower than our reply budget", async () => {
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: "42" }) }]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
    newId: counterNewId("id"),
  });

  await adapter.handle(inboundQuestion("conv-1", "what is the answer?"));

  const call = seen[0]!;
  assert.equal(call.body.method, "SendMessage");
  assert.deepEqual(
    (call.body.params as unknown as { configuration?: { returnImmediately?: boolean } }).configuration,
    { returnImmediately: true },
  );
});

test("a COMPLETED task whose text is an agent model-failure notice is rejected, not relayed as an answer", async () => {
  const notice =
    "xAI rejected this request as malformed.\n\nProvider said: HTTP 400\n\nYour request was not processed. Send it again if you still want me to carry it out.";
  const { fetch } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "ctx-1", answer: notice }) }]);
  const store = new InMemoryA2aContextStore();
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: store,
    fetch,
    newId: counterNewId("id"),
  });

  await assert.rejects(
    () => adapter.handle(inboundQuestion("conv-1", "what is the answer?")),
    (err: unknown) =>
      err instanceof A2aAdapterError &&
      /remote agent reported an internal error/.test(err.message) &&
      !err.message.includes("Provider said"),
  );
});

test("a submit that comes back WORKING is polled via GetTask until it reaches a terminal state", async () => {
  const { fetch, seen } = scriptedFetch([
    workingTask("t-1"),
    getTaskWorking("t-1"),
    getTaskCompleted({ taskId: "t-1", contextId: "ctx-1", answer: "polled answer" }),
  ].map((body) => ({ status: 200, body })));
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
    newId: counterNewId("id"),
    pollIntervalMs: 1,
  });

  const out = await adapter.handle(inboundQuestion("conv-1", "what is the answer?"));

  assert.equal(out.kind, "answer");
  assert.deepEqual(out.payload, { text: "polled answer" });
  assert.equal(seen.length, 3);
  assert.equal(seen[0]!.body.method, "SendMessage");
  assert.equal(seen[1]!.body.method, "GetTask");
  assert.deepEqual(seen[1]!.body.params, { id: "t-1" });
  assert.equal(seen[2]!.body.method, "GetTask");
});

test("polling that never reaches a terminal state before the deadline throws, instead of hanging forever", async () => {
  const { fetch } = scriptedFetch([workingTask("t-1"), getTaskWorking("t-1")].map((body) => ({ status: 200, body })));
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
    newId: counterNewId("id"),
    timeoutMs: 5,
    pollIntervalMs: 1,
  });

  await assert.rejects(
    () => adapter.handle(inboundQuestion("conv-1", "what is the answer?")),
    (err: unknown) => err instanceof A2aAdapterError && /did not complete before the reply timeout/.test(err.message),
  );
});

test("an RPC error returned by a GetTask poll surfaces as a secret-free A2aAdapterError", async () => {
  const { fetch } = scriptedFetch([
    { status: 200, body: workingTask("t-1") },
    { status: 200, body: { jsonrpc: "2.0", id: "r-2", error: { code: -32001, message: "Task not found" } } },
  ]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
    newId: counterNewId("id"),
    pollIntervalMs: 1,
  });

  await assert.rejects(
    () => adapter.handle(inboundQuestion("conv-1", "what is the answer?")),
    (err: unknown) => err instanceof A2aAdapterError && /-32001/.test(err.message),
  );
});

function namedQuestion(agent: unknown): Envelope {
  const q = inboundQuestion("conv-1", "hello");
  return { ...q, payload: { text: "hello", toAgent: agent } };
}

test("a question that names an agent goes to the origin the router gives, polls it, and keeps the same origin", async () => {
  const working = { jsonrpc: "2.0", id: "r", result: { task: { id: "t-1", contextId: "ctx", status: { state: "TASK_STATE_WORKING" } } } };
  const { fetch, seen } = scriptedFetch([
    { status: 200, body: working },
    { status: 200, body: { jsonrpc: "2.0", id: "r", result: completedTask({ contextId: "ctx", answer: "from reader" }).result.task } },
  ]);
  const asked: string[] = [];
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE,
    bearer: staticBearer(BEARER),
    contextStore: new InMemoryA2aContextStore(),
    fetch,
    newId: counterNewId("id"),
    pollIntervalMs: 1,
    routeAgent: async (agent) => {
      asked.push(agent);
      return `${BASE}/reader`;
    },
  });
  const out = await adapter.handle(namedQuestion("reader"));
  assert.deepEqual(out.payload, { text: "from reader" });
  assert.deepEqual(asked, ["reader"]);
  assert.deepEqual(seen.map((c) => c.url), [`${BASE}/reader/a2a/v1`, `${BASE}/reader/a2a/v1`]);
});

test("a named agent this peer cannot route to is refused, never answered by the default agent", async () => {
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "c", answer: "x" }) }]);
  const base = { baseUrl: BASE, bearer: staticBearer(BEARER), contextStore: new InMemoryA2aContextStore(), fetch, newId: counterNewId("id") };
  const noRoute = new A2aNativeAdapter({ ...base, routeAgent: async () => null });
  const noRouter = new A2aNativeAdapter(base);
  for (const adapter of [noRoute, noRouter]) {
    await assert.rejects(() => adapter.handle(namedQuestion("reader")), (e: unknown) => e instanceof A2aAdapterError && /no agent "reader"/.test(e.message));
  }
  await assert.rejects(() => noRoute.handle(namedQuestion(42)), (e: unknown) => e instanceof A2aAdapterError && /not text/.test(e.message));
  assert.equal(seen.length, 0);
});

test("a question that names no agent still goes to the default origin", async () => {
  const { fetch, seen } = scriptedFetch([{ status: 200, body: completedTask({ contextId: "c", answer: "x" }) }]);
  const adapter = new A2aNativeAdapter({
    baseUrl: BASE, bearer: staticBearer(BEARER), contextStore: new InMemoryA2aContextStore(), fetch, newId: counterNewId("id"),
    routeAgent: async () => { throw new Error("must not be asked"); },
  });
  await adapter.handle(namedQuestion(""));
  await adapter.handle(inboundQuestion("conv-1", "plain"));
  assert.deepEqual(seen.map((c) => c.url), [`${BASE}/a2a/v1`, `${BASE}/a2a/v1`]);
});
