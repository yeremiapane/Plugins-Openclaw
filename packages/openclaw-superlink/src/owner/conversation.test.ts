import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { HubClient, type FetchLike } from "../hub-client/client.js";
import { OwnerConversations, turnResource } from "./conversation.js";
import { LiveGuardSigner } from "./guard.js";
import { ownerIdentityFromSeed } from "./identity.js";
import { verify } from "../crypto/keys.js";
import { guardMessage } from "../crypto/messages.js";
import { MAX_INLINE_ATTACHMENT_BYTES } from "../protocol/attachment.js";

const BASE = "https://hub.example.com";
const BEARER = "owner-bearer-secret";
const identity = ownerIdentityFromSeed(new Uint8Array(32).fill(9));

interface Captured {
  url: string;
  body: any;
}

function fakeFetch(status: number, body: unknown): { fetch: FetchLike; seen: Captured[] } {
  const seen: Captured[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url, body: init.body === undefined ? undefined : JSON.parse(init.body as string) });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  };
  return { fetch, seen };
}

interface RoutedCaptured {
  url: string;
  body: any;
  headers: Record<string, string>;
}

function routedFetch(routes: Record<string, { status: number; body: unknown }>): { fetch: FetchLike; seen: RoutedCaptured[] } {
  const seen: RoutedCaptured[] = [];
  const fetch: FetchLike = async (url, init) => {
    const headers = init.headers as Record<string, string>;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    seen.push({ url, body, headers });
    const path = url.slice(BASE.length);
    const route = routes[path];
    if (!route) throw new Error(`routedFetch: no scripted route for ${path}`);
    return new Response(JSON.stringify(route.body), { status: route.status, headers: { "Content-Type": "application/json" } });
  };
  return { fetch, seen };
}

function counterRandom(): (n: number) => Uint8Array {
  let c = 1;
  return (n) => {
    const b = new Uint8Array(n);
    b[0] = c++;
    return b;
  };
}

function convos(fetch: FetchLike): OwnerConversations {
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  const guard = new LiveGuardSigner({ signer: identity, randomBytes: counterRandom(), now: () => 3_000 });
  return new OwnerConversations({ client, guard });
}

test("initiate POSTs /v1/conversations with a conversation.initiate guard bound to the question", async () => {
  const { fetch, seen } = fakeFetch(201, { conversationId: "c", turnId: "t", remoteContextId: "r", status: "active" });
  await convos(fetch).initiate({ peerId: "peer-7", question: "status?" });

  const call = seen[0]!;
  assert.equal(call.url, `${BASE}/v1/conversations`);
  assert.equal(call.body.peerId, "peer-7");
  assert.equal(call.body.question, "status?");

  const lg = call.body.liveGuard;
  assert.equal(lg.issuedAt, 3);
  const msg = guardMessage("conversation.initiate", turnResource("peer-7", "status?", undefined, undefined), new Uint8Array(Buffer.from(lg.nonce, "base64url")), lg.issuedAt);
  assert.ok(verify(identity.publicKey, msg, new Uint8Array(Buffer.from(lg.signature, "base64url"))));
});

test("two initiations mint two different nonces (per-initiation freshness)", async () => {
  const { fetch, seen } = fakeFetch(201, { conversationId: "c", turnId: "t", remoteContextId: "r", status: "active" });
  const c = convos(fetch);
  await c.initiate({ peerId: "peer-1", question: "q1" });
  await c.initiate({ peerId: "peer-1", question: "q2" });
  assert.notEqual(seen[0]!.body.liveGuard.nonce, seen[1]!.body.liveGuard.nonce);
  assert.notEqual(seen[0]!.body.liveGuard.signature, seen[1]!.body.liveGuard.signature);
});

test("followUp and answerClarification carry resource-bound live guards", async () => {
  const f = fakeFetch(200, { conversationId: "c", turnId: "t2" });
  await convos(f.fetch).followUp({ conversationId: "conv-1", question: "more?" });
  assert.equal(f.seen[0]!.url, `${BASE}/v1/conversations/conv-1/turns`);
  assert.equal(f.seen[0]!.body.question, "more?");
  assert.ok(f.seen[0]!.body.liveGuard);

  const a = fakeFetch(200, { messageId: "m-1" });
  await convos(a.fetch).answerClarification({
    clarificationMessageId: "clar-1",
    conversationId: "conv-1",
    requestId: "req-1",
    answer: "yes",
  });
  assert.equal(a.seen[0]!.url, `${BASE}/v1/clarifications/clar-1/answer`);
  assert.equal(a.seen[0]!.body.conversationId, "conv-1");
  assert.equal(a.seen[0]!.body.requestId, "req-1");
  assert.equal(a.seen[0]!.body.answer, "yes");
  assert.ok(a.seen[0]!.body.liveGuard);
});

test("initiate: a small (<= MAX_INLINE_ATTACHMENT_BYTES) attachment collapses inline — no upload call is made", async () => {
  const smallBytes = new Uint8Array([1, 2, 3, 4]);
  const { fetch, seen } = routedFetch({
    "/v1/conversations": { status: 201, body: { conversationId: "c", turnId: "t", remoteContextId: "r", status: "active" } },
  });

  await convos(fetch).initiate({
    peerId: "peer-1",
    question: "hi",
    attachments: [{ mimeType: "text/plain", name: "note.txt", bytes: smallBytes }],
  });

  const uploadCalls = seen.filter((c) => c.url === `${BASE}/v1/attachments`);
  assert.equal(uploadCalls.length, 0, "an inline attachment must never trigger an upload call");

  const call = seen.find((c) => c.url === `${BASE}/v1/conversations`)!;
  const refs = call.body.attachments;
  assert.equal(refs.length, 1);
  assert.equal(refs[0].id, undefined, "an inline ref must never carry an id");
  assert.equal(refs[0].mimeType, "text/plain");
  assert.equal(refs[0].name, "note.txt");
  assert.equal(refs[0].sizeBytes, smallBytes.length);
  assert.equal(refs[0].data, Buffer.from(smallBytes).toString("base64"));
  assert.equal(refs[0].sha256, createHash("sha256").update(smallBytes).digest("hex"), "sha256 must match the actual bytes");
});

test("initiate: no attachments means the request body never carries an `attachments` key at all", async () => {
  const { fetch, seen } = routedFetch({
    "/v1/conversations": { status: 201, body: { conversationId: "c", turnId: "t", remoteContextId: "r", status: "active" } },
  });
  await convos(fetch).initiate({ peerId: "peer-1", question: "hi" });
  assert.equal("attachments" in seen[0]!.body, false);
});

test("followUp: an attachment > MAX_INLINE_ATTACHMENT_BYTES is uploaded first, then referenced by id (not inline)", async () => {
  const bigBytes = new Uint8Array(MAX_INLINE_ATTACHMENT_BYTES + 1).fill(42);
  const expectedSha256 = createHash("sha256").update(bigBytes).digest("hex");
  const { fetch, seen } = routedFetch({
    "/v1/attachments": {
      status: 201,
      body: { id: "att_99", mimeType: "application/pdf", name: "doc.pdf", sizeBytes: bigBytes.length, sha256: expectedSha256, status: "stored" },
    },
    "/v1/conversations/conv-1/turns": { status: 200, body: { conversationId: "conv-1", turnId: "t2" } },
  });

  await convos(fetch).followUp({
    conversationId: "conv-1",
    question: "see attached",
    attachments: [{ mimeType: "application/pdf", name: "doc.pdf", bytes: bigBytes }],
  });

  const uploadCall = seen.find((c) => c.url === `${BASE}/v1/attachments`);
  assert.ok(uploadCall, "a large attachment must trigger exactly one upload call");
  assert.equal(uploadCall!.body, bigBytes, "the raw bytes must be uploaded verbatim as the body");
  assert.equal(uploadCall!.headers["X-SuperLink-Attachment-Conversation-Id"], "conv-1");
  assert.equal(uploadCall!.headers["X-SuperLink-Attachment-Sha256"], expectedSha256);
  assert.ok(uploadCall!.headers["X-SuperLink-Live-Guard"], "upload must carry its own fresh attachment.upload live-guard");

  const turnCall = seen.find((c) => c.url === `${BASE}/v1/conversations/conv-1/turns`)!;
  const refs = turnCall.body.attachments;
  assert.equal(refs.length, 1);
  assert.equal(refs[0].id, "att_99", "a by-reference ref must carry the id returned by the Hub");
  assert.equal(refs[0].data, undefined, "a by-reference ref must never also carry inline data");
  assert.equal(refs[0].sha256, expectedSha256);
  assert.equal(refs[0].sizeBytes, bigBytes.length);
});

test("followUp: two large attachments each mint their OWN fresh attachment.upload live-guard (no nonce reuse)", async () => {
  const bytesA = new Uint8Array(MAX_INLINE_ATTACHMENT_BYTES + 1).fill(1);
  const bytesB = new Uint8Array(MAX_INLINE_ATTACHMENT_BYTES + 1).fill(2);
  const { fetch, seen } = routedFetch({
    "/v1/attachments": { status: 201, body: { id: "att_x", mimeType: "application/octet-stream", name: "", sizeBytes: 1, sha256: "a".repeat(64), status: "stored" } },
    "/v1/conversations/conv-1/turns": { status: 200, body: { conversationId: "conv-1", turnId: "t2" } },
  });

  await convos(fetch).followUp({
    conversationId: "conv-1",
    question: "two files",
    attachments: [
      { mimeType: "application/octet-stream", bytes: bytesA },
      { mimeType: "application/octet-stream", bytes: bytesB },
    ],
  });

  const uploadCalls = seen.filter((c) => c.url === `${BASE}/v1/attachments`);
  assert.equal(uploadCalls.length, 2);
  assert.notEqual(
    uploadCalls[0]!.headers["X-SuperLink-Live-Guard"],
    uploadCalls[1]!.headers["X-SuperLink-Live-Guard"],
    "every upload must mint its own live-guard token — one proof must never authorise two uploads",
  );
});

test("initiate: a large attachment with no existing conversation to upload against is rejected, never silently dropped", async () => {
  const { fetch, seen } = routedFetch({});
  const bigBytes = new Uint8Array(MAX_INLINE_ATTACHMENT_BYTES + 1);
  await assert.rejects(
    () => convos(fetch).initiate({ peerId: "peer-1", question: "hi", attachments: [{ mimeType: "application/pdf", bytes: bigBytes }] }),
    /no conversation exists yet/,
  );
  assert.equal(seen.length, 0, "must not reach the Hub at all — fail before any request");
});
