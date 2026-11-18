import { test } from "node:test";
import assert from "node:assert/strict";
import { HubClient, type FetchLike } from "../hub-client/client.js";
import { OwnerConversations } from "./conversation.js";
import { LiveGuardSigner } from "./guard.js";
import { ownerIdentityFromSeed } from "./identity.js";
import { createAskTool, ASK_TOOL_NAME, type WaitFn } from "./tool.js";
import { ConversationTracker } from "./conversation-tracker.js";
import type { OwnerIdentityProvider } from "../sdk/adapter.js";
import type { OwnerWssConfig, WaitForAnswerResult } from "./wss-subscriber.js";

const BASE = "https://hub.example.com";
const WSS_CONFIG: OwnerWssConfig = { hubBaseUrl: BASE, bearer: "b" };
const INSTANT_ANSWER_WAIT: WaitFn = async (): Promise<WaitForAnswerResult> => ({ answered: true, text: "answer" });
const identity = ownerIdentityFromSeed(new Uint8Array(32).fill(5));

const STALE_SECRET = "STALE-SESSION-SECRET-xyz";

interface Captured {
  url: string;
  body: any;
}

function fakeFetch(): { fetch: FetchLike; seen: Captured[] } {
  const seen: Captured[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url, body: init.body === undefined ? undefined : JSON.parse(init.body as string) });
    return new Response(JSON.stringify({ conversationId: "c", turnId: "t", remoteContextId: "r", status: "active" }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetch, seen };
}

function makeConversations(fetch: FetchLike): OwnerConversations {
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: "b" });
  const guard = new LiveGuardSigner({ signer: identity, randomBytes: (n) => new Uint8Array(n).fill(1), now: () => 0 });
  return new OwnerConversations({ client, guard });
}

function owner(senderIsOwner: boolean, currentThrows: boolean): OwnerIdentityProvider {
  return {
    senderIsOwner: () => senderIsOwner,
    assertInvocationCurrent: () => {
      if (currentThrows) throw new Error(STALE_SECRET);
    },
  };
}

function ownerGoesStaleAfterFirstCheck(): OwnerIdentityProvider {
  let calls = 0;
  return {
    senderIsOwner: () => true,
    assertInvocationCurrent: () => {
      calls += 1;
      if (calls > 1) throw new Error(STALE_SECRET);
    },
  };
}

test(`${ASK_TOOL_NAME} refuses a non-owner caller and issues NO request`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "peer-1", question: "q" }, owner(false, false))),
    (e: unknown) => e instanceof Error && /not the authenticated owner/.test(e.message),
  );
  assert.equal(seen.length, 0, "non-owner must not reach the Hub");
});

test(`${ASK_TOOL_NAME} refuses when invocation is not current, leaking no secret`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "peer-1", question: "q" }, owner(true, true))),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.ok(!e.message.includes(STALE_SECRET), "refusal must not echo the host error detail");
      assert.ok(!(e.stack ?? "").includes(STALE_SECRET));
      return true;
    },
  );
  assert.equal(seen.length, 0, "stale invocation must not reach the Hub");
});

test(`${ASK_TOOL_NAME} initiates only when BOTH identity and live-intent pass`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });
  const res = (await tool.handler({ peerId: "peer-9", question: "hello" }, owner(true, false))) as {
    conversationId: string;
  };
  assert.equal(res.conversationId, "c");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, `${BASE}/v1/conversations`);
  assert.equal(seen[0]!.body.peerId, "peer-9");
  assert.ok(seen[0]!.body.liveGuard, "a live-guard must be minted once both gates pass");
});

test(`${ASK_TOOL_NAME} rejects malformed input only after the identity gates pass`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });
  await assert.rejects(() => Promise.resolve(tool.handler({ peerId: "", question: "q" }, owner(true, false))), /peerId/);
  assert.equal(seen.length, 0);
});

test(`${ASK_TOOL_NAME} owner identity is read fresh per invocation, never stale-captured`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });

  const res1 = (await tool.handler({ peerId: "peer-1", question: "q1" }, owner(true, false))) as {
    conversationId: string;
  };
  assert.equal(res1.conversationId, "c");
  assert.equal(seen.length, 1, "owner invocation reaches the Hub");

  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "peer-1", question: "q2" }, owner(false, false))),
    /not the authenticated owner/,
  );
  assert.equal(seen.length, 1, "non-owner invocation must not reach the Hub");

  const res3 = (await tool.handler({ peerId: "peer-1", question: "q3" }, owner(true, false))) as {
    conversationId: string;
  };
  assert.equal(res3.conversationId, "c");
  assert.equal(seen.length, 2, "second owner invocation also reaches the Hub");
});

test(`${ASK_TOOL_NAME} refuses if the invocation goes stale while the Hub call is in flight`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "peer-1", question: "q" }, ownerGoesStaleAfterFirstCheck())),
    (e: unknown) => {
      assert.ok(e instanceof Error && /no longer current/.test(e.message));
      assert.ok(!e.message.includes(STALE_SECRET), "refusal must not echo the host error detail");
      return true;
    },
  );
});

test(`${ASK_TOOL_NAME} parses a small attachment and forwards it inline to the Hub`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });
  const bytes = new Uint8Array([1, 2, 3]);
  const res = (await tool.handler(
    { peerId: "peer-1", question: "q", attachments: [{ mimeType: "text/plain", name: "a.txt", bytes }] },
    owner(true, false),
  )) as { conversationId: string };
  assert.equal(res.conversationId, "c");
  assert.equal(seen.length, 1, "no separate upload call for an inline attachment");
  const refs = seen[0]!.body.attachments;
  assert.equal(refs.length, 1);
  assert.equal(refs[0].mimeType, "text/plain");
  assert.equal(refs[0].name, "a.txt");
  assert.equal(refs[0].data, Buffer.from(bytes).toString("base64"));
});

test(`${ASK_TOOL_NAME} accepts a call with no attachments field (unchanged behaviour)`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });
  await tool.handler({ peerId: "peer-1", question: "q" }, owner(true, false));
  assert.equal("attachments" in seen[0]!.body, false);
});

test(`${ASK_TOOL_NAME} rejects an attachments entry missing mimeType, issuing no request`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });
  await assert.rejects(
    () =>
      Promise.resolve(
        tool.handler({ peerId: "peer-1", question: "q", attachments: [{ bytes: new Uint8Array([1]) }] }, owner(true, false)),
      ),
    /mimeType/,
  );
  assert.equal(seen.length, 0);
});

test(`${ASK_TOOL_NAME} rejects an attachments entry with empty bytes, issuing no request`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });
  await assert.rejects(
    () =>
      Promise.resolve(
        tool.handler(
          { peerId: "peer-1", question: "q", attachments: [{ mimeType: "text/plain", bytes: new Uint8Array(0) }] },
          owner(true, false),
        ),
      ),
    /bytes/,
  );
  assert.equal(seen.length, 0);
});

test(`${ASK_TOOL_NAME} rejects a non-array attachments field, issuing no request`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, _waitFn: INSTANT_ANSWER_WAIT });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "peer-1", question: "q", attachments: "nope" }, owner(true, false))),
    /attachments must be an array/,
  );
  assert.equal(seen.length, 0);
});

test(`${ASK_TOOL_NAME} records the conversation before waiting and names it when the peer is already busy`, async () => {
  const tracker = new ConversationTracker();
  let call = 0;
  const fetch: FetchLike = async () => {
    call += 1;
    if (call === 1) {
      return new Response(JSON.stringify({ conversationId: "conv_lost", turnId: "t", remoteContextId: "r", status: "active" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ title: "busy", reason: "max_concurrent_turns" }), {
      status: 429,
      headers: { "Content-Type": "application/problem+json" },
    });
  };
  const hangingWait: WaitFn = async () => {
    throw new Error("transport dropped");
  };
  const tool = createAskTool({ conversations: makeConversations(fetch), wssConfig: WSS_CONFIG, tracker, _waitFn: hangingWait });
  await assert.rejects(() => Promise.resolve(tool.handler({ peerId: "peer-1", question: "q1" }, owner(true, false))));
  assert.equal(tracker.forPeer("peer-1")?.conversationId, "conv_lost", "id must be recorded before the wait");

  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "peer-1", question: "q2" }, owner(true, false))),
    (e: unknown) => e instanceof Error && /unanswered conversation open/.test(e.message) && /conv_lost/.test(e.message),
  );
});
