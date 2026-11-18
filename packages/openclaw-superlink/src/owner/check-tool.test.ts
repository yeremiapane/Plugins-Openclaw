import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { HubClient, type FetchLike } from "../hub-client/client.js";
import { OwnerCommands } from "./commands.js";
import { LiveGuardSigner } from "./guard.js";
import { ownerIdentityFromSeed } from "./identity.js";
import { createCheckTool, CHECK_TOOL_NAME, type CheckToolResult } from "./check-tool.js";
import type { OwnerAttachmentSink } from "./attachment-sink.js";
import { ConversationTracker } from "./conversation-tracker.js";
import type { OwnerIdentityProvider } from "../sdk/adapter.js";
import type { ListMessagesResponse } from "../hub-client/types.js";

const BASE = "https://hub.example.com";
const identity = ownerIdentityFromSeed(new Uint8Array(32).fill(5));

interface Captured {
  url: string;
}

function fakeFetch(body: ListMessagesResponse): { fetch: FetchLike; seen: Captured[] } {
  const seen: Captured[] = [];
  const fetch: FetchLike = async (url) => {
    seen.push({ url });
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { fetch, seen };
}

function makeCommands(fetch: FetchLike): OwnerCommands {
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: "b" });
  const guard = new LiveGuardSigner({ signer: identity, randomBytes: (n) => new Uint8Array(n).fill(1), now: () => 0 });
  return new OwnerCommands({ client, identity, guard });
}

function owner(senderIsOwner: boolean): OwnerIdentityProvider {
  return {
    senderIsOwner: () => senderIsOwner,
    assertInvocationCurrent: () => {},
  };
}

function fakeRoutedFetch(routes: Record<string, () => Response>): { fetch: FetchLike; seen: string[] } {
  const seen: string[] = [];
  const fetch: FetchLike = async (url) => {
    seen.push(url);
    const route = routes[url];
    if (!route) throw new Error(`fakeRoutedFetch: no route stubbed for ${url}`);
    return route();
  };
  return { fetch, seen };
}

function fakeSink(): { sink: OwnerAttachmentSink; calls: { count: number } } {
  const calls = { count: 0 };
  const sink: OwnerAttachmentSink = {
    async ensure(conversationId, attachmentId, name, _mimeType, fetchBytes) {
      calls.count++;
      await fetchBytes();
      return { path: `/fake/${conversationId}/${attachmentId}-${name ?? "attachment"}` };
    },
  };
  return { sink, calls };
}

test(`${CHECK_TOOL_NAME} refuses a non-owner caller and issues NO request`, async () => {
  const { fetch, seen } = fakeFetch({ peerId: "peer_1", messages: [] });
  const tool = createCheckTool({ commands: makeCommands(fetch) });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ conversationId: "conv_1" }, owner(false))),
    (e: unknown) => e instanceof Error && /not the authenticated owner/.test(e.message),
  );
  assert.equal(seen.length, 0, "non-owner must not reach the Hub");
});

test(`${CHECK_TOOL_NAME} rejects malformed input only after the identity gate passes`, async () => {
  const { fetch, seen } = fakeFetch({ peerId: "peer_1", messages: [] });
  const tool = createCheckTool({ commands: makeCommands(fetch) });
  await assert.rejects(() => Promise.resolve(tool.handler({}, owner(true))), /conversationId/);
  assert.equal(seen.length, 0);
});

test(`${CHECK_TOOL_NAME} reports still waiting when no ANSWER exists yet`, async () => {
  const { fetch } = fakeFetch({
    peerId: "peer_1",
    messages: [{ id: "msg_1", kind: "QUESTION", createdAt: "2026-01-01T00:00:00Z", text: "status?" }],
  });
  const tool = createCheckTool({ commands: makeCommands(fetch) });
  const res = (await tool.handler({ conversationId: "conv_1" }, owner(true))) as CheckToolResult;
  assert.equal(res.peerId, "peer_1");
  assert.equal(res.stillWaiting, true);
  assert.equal(res.latestAnswerText, undefined);
});

test(`${CHECK_TOOL_NAME} reports the latest answer text and originating peerId`, async () => {
  const { fetch, seen } = fakeFetch({
    peerId: "peer_1",
    messages: [
      { id: "msg_1", kind: "QUESTION", createdAt: "2026-01-01T00:00:00Z", text: "status?" },
      { id: "msg_2", kind: "ANSWER", createdAt: "2026-01-01T00:01:00Z", text: "all good" },
    ],
  });
  const tool = createCheckTool({ commands: makeCommands(fetch) });
  const res = (await tool.handler({ conversationId: "conv_1" }, owner(true))) as CheckToolResult;
  assert.equal(seen[0]!.url, `${BASE}/v1/conversations/conv_1/messages`);
  assert.equal(res.peerId, "peer_1");
  assert.equal(res.stillWaiting, false);
  assert.equal(res.latestAnswerText, "all good");
});

test(`${CHECK_TOOL_NAME} surfaces an outstanding clarification request distinctly from an answer`, async () => {
  const { fetch } = fakeFetch({
    peerId: "peer_1",
    messages: [
      { id: "msg_1", kind: "QUESTION", createdAt: "2026-01-01T00:00:00Z", text: "deploy it" },
      { id: "msg_2", kind: "CLARIFICATION_REQUEST", createdAt: "2026-01-01T00:01:00Z", text: "which env?" },
    ],
  });
  const tool = createCheckTool({ commands: makeCommands(fetch) });
  const res = (await tool.handler({ conversationId: "conv_1" }, owner(true))) as CheckToolResult;
  assert.equal(res.stillWaiting, true);
  assert.equal(res.awaitingClarificationText, "which env?");
  assert.equal(res.latestAnswerText, undefined);
});

test(`${CHECK_TOOL_NAME} reports answer attachment metadata without a path when no sink is configured`, async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const { fetch } = fakeFetch({
    peerId: "peer_1",
    messages: [
      {
        id: "msg_1",
        kind: "ANSWER",
        createdAt: "2026-01-01T00:01:00Z",
        text: "here you go",
        attachments: [{ id: "att-1", mimeType: "image/png", name: "pic.png", sizeBytes: 3, sha256 }],
      },
    ],
  });
  const tool = createCheckTool({ commands: makeCommands(fetch) });
  const res = (await tool.handler({ conversationId: "conv_1" }, owner(true))) as CheckToolResult;
  assert.equal(res.latestAnswerAttachments?.length, 1);
  assert.equal(res.latestAnswerAttachments?.[0]!.path, undefined);
  assert.equal(res.latestAnswerAttachments?.[0]!.name, "pic.png");
  assert.equal(res.latestAnswerAttachments?.[0]!.mimeType, "image/png");
});

test(`${CHECK_TOOL_NAME} downloads an id-referenced answer attachment, verifies sha256, and writes it via the sink`, async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const { fetch, seen } = fakeRoutedFetch({
    [`${BASE}/v1/conversations/conv_1/messages`]: () =>
      new Response(
        JSON.stringify({
          peerId: "peer_1",
          messages: [
            {
              id: "msg_1",
              kind: "ANSWER",
              createdAt: "2026-01-01T00:01:00Z",
              text: "here you go",
              attachments: [{ id: "att-1", mimeType: "image/png", name: "pic.png", sizeBytes: 3, sha256 }],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    [`${BASE}/v1/attachments/att-1`]: () => new Response(bytes, { status: 200, headers: { "Content-Type": "image/png" } }),
  });
  const { sink, calls } = fakeSink();
  const tool = createCheckTool({ commands: makeCommands(fetch), attachmentSink: sink });
  const res = (await tool.handler({ conversationId: "conv_1" }, owner(true))) as CheckToolResult;

  assert.equal(calls.count, 1);
  assert.equal(res.latestAnswerAttachments?.[0]!.path, "/fake/conv_1/att-1-pic.png");
  assert.ok(seen.includes(`${BASE}/v1/attachments/att-1`), "must have downloaded the attachment by id");
});

test(`${CHECK_TOOL_NAME} resolves an inline-data answer attachment via the sink without downloading`, async () => {
  const bytes = new Uint8Array([9, 9, 9]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const data = Buffer.from(bytes).toString("base64");
  const { fetch, seen } = fakeFetch({
    peerId: "peer_1",
    messages: [
      {
        id: "msg_1",
        kind: "ANSWER",
        createdAt: "2026-01-01T00:01:00Z",
        text: "here you go",
        attachments: [{ mimeType: "text/plain", name: "note.txt", sizeBytes: 3, sha256, data }],
      },
    ],
  });
  const { sink, calls } = fakeSink();
  const tool = createCheckTool({ commands: makeCommands(fetch), attachmentSink: sink });
  const res = (await tool.handler({ conversationId: "conv_1" }, owner(true))) as CheckToolResult;

  assert.equal(calls.count, 1);
  assert.equal(seen.length, 1, "must only call listMessages, never download");
  assert.equal(res.latestAnswerAttachments?.[0]!.path, `/fake/conv_1/${sha256}-note.txt`);
});

test(`${CHECK_TOOL_NAME} rejects an answer attachment whose bytes do not match the declared sha256`, async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const wrongSha256 = createHash("sha256").update(new Uint8Array([9, 9, 9])).digest("hex");
  const { fetch } = fakeRoutedFetch({
    [`${BASE}/v1/conversations/conv_1/messages`]: () =>
      new Response(
        JSON.stringify({
          peerId: "peer_1",
          messages: [
            {
              id: "msg_1",
              kind: "ANSWER",
              createdAt: "2026-01-01T00:01:00Z",
              text: "here you go",
              attachments: [{ id: "att-1", mimeType: "image/png", name: "pic.png", sizeBytes: 3, sha256: wrongSha256 }],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    [`${BASE}/v1/attachments/att-1`]: () => new Response(bytes, { status: 200, headers: { "Content-Type": "image/png" } }),
  });
  const { sink } = fakeSink();
  const tool = createCheckTool({ commands: makeCommands(fetch), attachmentSink: sink });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ conversationId: "conv_1" }, owner(true))),
    /sha256 mismatch/,
  );
});

test(`${CHECK_TOOL_NAME} recovers the last-opened conversation when conversationId is omitted`, async () => {
  const { fetch, seen } = fakeFetch({ peerId: "peer_1", messages: [] });
  const tracker = new ConversationTracker();
  tracker.record("peer_1", "conv_old");
  tracker.record("peer_2", "conv_other");
  tracker.record("peer_1", "conv_lost");
  const tool = createCheckTool({ commands: makeCommands(fetch), tracker });

  await tool.handler({ peerId: "peer_1" }, owner(true));
  assert.match(seen[0]!.url, /conv_lost/, "per-peer fallback must pick that peer's latest conversation");

  await tool.handler({}, owner(true));
  assert.match(seen[1]!.url, /conv_lost/, "no-arg fallback must pick the latest conversation overall");
});

test(`${CHECK_TOOL_NAME} still requires conversationId when nothing is tracked`, async () => {
  const { fetch, seen } = fakeFetch({ peerId: "peer_1", messages: [] });
  const tool = createCheckTool({ commands: makeCommands(fetch), tracker: new ConversationTracker() });
  await assert.rejects(
    () => Promise.resolve(tool.handler({}, owner(true))),
    (e: unknown) => e instanceof Error && /conversationId is required/.test(e.message),
  );
  assert.equal(seen.length, 0);
});

test(`${CHECK_TOOL_NAME} wait:true blocks on the WSS wait before listing, and ignores wait failures`, async () => {
  const { fetch, seen } = fakeFetch({ peerId: "peer_1", messages: [] });
  const tracker = new ConversationTracker();
  tracker.record("peer_1", "conv_lost");
  const order: string[] = [];
  const tool = createCheckTool({
    commands: makeCommands(async (url, init) => {
      order.push("list");
      return fetch(url, init);
    }),
    tracker,
    wssConfig: { hubBaseUrl: BASE, bearer: "b" },
    _waitFn: async (_c, id, ms) => {
      order.push(`wait:${id}:${ms}`);
      throw new Error("ws down");
    },
  });
  await tool.handler({ wait: true }, owner(true));
  assert.deepEqual(order, ["wait:conv_lost:600000", "list"]);
  assert.equal(seen.length, 1);

  order.length = 0;
  await tool.handler({ conversationId: "conv_lost" }, owner(true));
  assert.deepEqual(order, ["list"], "wait must be opt-in");
});

test(`${CHECK_TOOL_NAME} treats wait:"true" (string, as LLMs send it) as wait:true`, async () => {
  const { fetch } = fakeFetch({ peerId: "peer_1", messages: [] });
  let waited = 0;
  const tool = createCheckTool({
    commands: makeCommands(fetch),
    wssConfig: { hubBaseUrl: BASE, bearer: "b" },
    _waitFn: async () => {
      waited += 1;
      return { answered: false };
    },
  });
  await tool.handler({ conversationId: "conv_1", wait: "true" }, owner(true));
  await tool.handler({ conversationId: "conv_1", wait: "false" }, owner(true));
  assert.equal(waited, 1);
});
