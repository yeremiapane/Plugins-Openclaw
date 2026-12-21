import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { HubClient, HubError, type FetchLike } from "./client.js";
import { ed25519FromSeed, sign, verify } from "../crypto/keys.js";
import { peerAttachmentAuthMessage, type GuardAction } from "../crypto/messages.js";
import { LiveGuardSigner } from "../owner/guard.js";
import { ownerIdentityFromSeed } from "../owner/identity.js";

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(status: number, bodyObj: unknown): { fetch: FetchLike; seen: Captured[] } {
  const seen: Captured[] = [];
  const fetch: FetchLike = async (url, init) => {
    const headers = init.headers as Record<string, string>;
    seen.push({
      url,
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body as string),
    });
    const payload = bodyObj === undefined ? "" : JSON.stringify(bodyObj);
    return new Response(payload, { status, headers: { "Content-Type": "application/json" } });
  };
  return { fetch, seen };
}

function fakeFetchRaw(
  status: number,
  responseBody: string | Uint8Array | null,
  responseHeaders?: Record<string, string>,
): { fetch: FetchLike; seen: Captured[] } {
  const seen: Captured[] = [];
  const fetch: FetchLike = async (url, init) => {
    const headers = init.headers as Record<string, string>;
    seen.push({ url, method: init.method ?? "GET", headers, body: init.body });
    return new Response(responseBody, { status, ...(responseHeaders !== undefined ? { headers: responseHeaders } : {}) });
  };
  return { fetch, seen };
}

const BASE = "https://hub.example.com";
const BEARER = "super-secret-bearer-token";
const GUARD = { nonce: "n", issuedAt: 1, signature: "s" };

test("mintInvite builds POST /v1/invites with bearer and JSON body", async () => {
  const { fetch, seen } = fakeFetch(201, {
    inviteId: "inv-1",
    token: "raw-token",
    scope: "peer.invite",
    label: "laptop",
    expiresAt: "2026-10-21T09:00:00Z",
  });
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  const res = await client.mintInvite({
    label: "laptop",
    liveGuard: { nonce: "n", issuedAt: 1, signature: "s" },
  });
  assert.equal(res.inviteId, "inv-1");
  assert.equal(res.token, "raw-token");
  const call = seen[0]!;
  assert.equal(call.method, "POST");
  assert.equal(call.url, `${BASE}/v1/invites`);
  assert.equal(call.headers["Authorization"], `Bearer ${BEARER}`);
  assert.equal(call.headers["Content-Type"], "application/json");
  assert.deepEqual(call.body, { label: "laptop", liveGuard: { nonce: "n", issuedAt: 1, signature: "s" } });
});

test("redeem is unauthenticated (no Authorization header)", async () => {
  const { fetch, seen } = fakeFetch(201, {
    pairingId: "p",
    peerId: "peer",
    ownerAFingerprint: "A",
    peerBFingerprint: "B",
    verificationNonce: "nb64",
    sas: "SAS",
    inviteId: "inv",
    pairingExpiresAt: "2026-10-21T09:00:00Z",
    verificationNonceHash: "deadbeef",
    state: "pending_b_approval",
  });
  const client = new HubClient({ baseUrl: BASE, fetch });
  const res = await client.redeem({ token: "t", peerPublicKey: "pk", proof: "pf" });
  assert.equal(res.state, "pending_b_approval");
  assert.equal(res.inviteId, "inv");
  const call = seen[0]!;
  assert.equal(call.url, `${BASE}/v1/enroll/redeem`);
  assert.equal(call.headers["Authorization"], undefined);
});

test("a ULID-style path id builds the correct path and GET sends no body", async () => {
  const id = "01JBVZ3K7Q9N2M4P6R8T0W_X-Y";
  const { fetch, seen } = fakeFetch(200, {
    pairingId: id,
    inviteId: "i",
    peerId: "peer",
    state: "active",
    ownerAFingerprint: "A",
    peerBFingerprint: "B",
    verificationNonceHash: "ab",
    expiresAt: "2026-10-21T09:00:00Z",
    createdAt: "2026-10-21T08:00:00Z",
  });
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  await client.getPairing(id);
  const call = seen[0]!;
  assert.equal(call.method, "GET");
  assert.equal(call.url, `${BASE}/v1/pairings/${id}`);
  assert.equal(call.body, undefined);
});

test("a path id outside the allowlist fails closed before any request", async () => {
  for (const bad of ["..", ".", "a/b", "", "a.b", "a b", "a%2e", "../approve-local"]) {
    const { fetch, seen } = fakeFetch(200, {});
    const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
    await assert.rejects(
      () => client.getPairing(bad),
      (e: unknown) =>
        e instanceof HubError &&
        e.status === 0 &&
        e.title === "invalid path identifier" &&
        (bad.length === 0 || !e.message.includes(bad)),
    );
    assert.equal(seen.length, 0, `must not issue a request for id ${JSON.stringify(bad)}`);
  }
});

test("path-id validation applies to every id-bearing method", async () => {
  const { fetch, seen } = fakeFetch(200, {});
  const c = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  const calls = [
    () => c.approveLocal("..", { expectedAFingerprint: "A", signature: "s" }),
    () => c.approveOwner("..", { expectedBFingerprint: "B", signature: "s", liveGuard: { nonce: "n", issuedAt: 1, signature: "s" } }),
    () => c.reject("..", { reason: "r", liveGuard: GUARD }),
    () => c.getPairing(".."),
    () => c.revoke("a/b", { reason: "r", liveGuard: GUARD }),
    () => c.askFollowUp(".", { question: "q", liveGuard: GUARD }),
    () => c.answerClarification("a.b", { conversationId: "c", requestId: "r", answer: "a", liveGuard: GUARD }),
  ];
  for (const call of calls) {
    await assert.rejects(call, (e: unknown) => e instanceof HubError && e.status === 0);
  }
  assert.equal(seen.length, 0);
});

test("listPairings and listPeers hit the right GET paths", async () => {
  const p = fakeFetch(200, { pairings: [] });
  await new HubClient({ baseUrl: BASE, fetch: p.fetch, bearer: BEARER }).listPairings();
  assert.equal(p.seen[0]!.url, `${BASE}/v1/pairings`);
  const q = fakeFetch(200, { peers: [] });
  await new HubClient({ baseUrl: BASE, fetch: q.fetch, bearer: BEARER }).listPeers();
  assert.equal(q.seen[0]!.url, `${BASE}/v1/peers`);
});

test("per-call bearer overrides the client default", async () => {
  const { fetch, seen } = fakeFetch(200, { status: "ok" });
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: "default" });
  await client.reject("pair-1", { reason: "nope", liveGuard: GUARD }, "override-bearer");
  assert.equal(seen[0]!.headers["Authorization"], "Bearer override-bearer");
});

test("owner route without any bearer fails closed with HubError 401", async () => {
  const { fetch, seen } = fakeFetch(200, {});
  const client = new HubClient({ baseUrl: BASE, fetch });
  await assert.rejects(() => client.listPeers(), (e: unknown) => e instanceof HubError && e.status === 401);
  assert.equal(seen.length, 0, "must not even issue the request");
});

test("non-2xx maps to a HubError carrying only status + title", async () => {
  const { fetch } = fakeFetch(403, { status: 403, title: "Forbidden" });
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  await assert.rejects(
    () => client.approveOwner("p", { expectedBFingerprint: "B", signature: "sig", liveGuard: { nonce: "n", issuedAt: 1, signature: "s" } }),
    (e: unknown) => {
      assert.ok(e instanceof HubError);
      assert.equal(e.status, 403);
      assert.equal(e.title, "Forbidden");
      const dump = JSON.stringify({ msg: e.message, title: e.title }) + String(e.stack ?? "");
      assert.ok(!dump.includes(BEARER));
      assert.ok(!dump.includes("sig"));
      assert.ok(!dump.includes("Bearer"));
      return true;
    },
  );
});

test("quota response exposes only an allowlisted stable reason", async () => {
  const { fetch } = fakeFetch(429, {
    status: 429,
    title: "Too Many Requests",
    reason: "max_concurrent_turns",
  });
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  await assert.rejects(
    () => client.openConversation({
      peerId: "peer_1",
      question: "status?",
      liveGuard: { nonce: "n", issuedAt: 1, signature: "s" },
    }),
    (e: unknown) => {
      assert.ok(e instanceof HubError);
      assert.equal(e.status, 429);
      assert.equal(e.reason, "max_concurrent_turns");
      assert.ok(!e.message.includes(BEARER));
      return true;
    },
  );
});

test("transport failure maps to HubError status 0 with no detail", async () => {
  const fetch: FetchLike = async () => {
    throw new Error("ECONNREFUSED to 10.0.0.1:443");
  };
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  await assert.rejects(
    () => client.listPeers(),
    (e: unknown) => {
      assert.ok(e instanceof HubError);
      assert.equal(e.status, 0);
      assert.ok(!e.message.includes("10.0.0.1"));
      return true;
    },
  );
});

test("malformed success body becomes a HubError, not a raw throw", async () => {
  const fetch: FetchLike = async () => new Response("{not json", { status: 200 });
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  await assert.rejects(() => client.listPeers(), (e: unknown) => e instanceof HubError);
});

test("trailing slashes in baseUrl are normalised", async () => {
  const { fetch, seen } = fakeFetch(200, { peers: [] });
  const client = new HubClient({ baseUrl: `${BASE}///`, fetch, bearer: BEARER });
  await client.listPeers();
  assert.equal(seen[0]!.url, `${BASE}/v1/peers`);
});

const SHA256_FIXTURE = "a".repeat(64);

test("uploadAttachment POSTs /v1/attachments with the exact ADR-009 headers, raw body, bearer and live-guard token", async () => {
  const { fetch, seen } = fakeFetchRaw(
    201,
    JSON.stringify({ id: "att_1", mimeType: "image/png", name: "pic.png", sizeBytes: 3, sha256: SHA256_FIXTURE, status: "stored" }),
    { "Content-Type": "application/json" },
  );
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  const bytes = new Uint8Array([1, 2, 3]);
  const res = await client.uploadAttachment({
    bytes,
    mimeType: "image/png",
    name: "pic.png",
    sha256: SHA256_FIXTURE,
    conversationId: "conv_1",
    liveGuardToken: "opaque-live-guard-token",
  });

  assert.equal(res.id, "att_1");
  assert.equal(res.status, "stored");

  const call = seen[0]!;
  assert.equal(call.method, "POST");
  assert.equal(call.url, `${BASE}/v1/attachments`);
  assert.equal(call.body, bytes, "the raw bytes must be sent verbatim as the body, never JSON-wrapped");
  assert.equal(call.headers["Authorization"], `Bearer ${BEARER}`);
  assert.equal(call.headers["X-SuperLink-Attachment-Conversation-Id"], "conv_1");
  assert.equal(call.headers["X-SuperLink-Attachment-Mime-Type"], "image/png");
  assert.equal(call.headers["X-SuperLink-Attachment-Name"], "pic.png");
  assert.equal(call.headers["X-SuperLink-Attachment-Sha256"], SHA256_FIXTURE);
  assert.equal(call.headers["X-SuperLink-Live-Guard"], "opaque-live-guard-token");
});

test("uploadAttachment omits the name header when no name is supplied", async () => {
  const { fetch, seen } = fakeFetchRaw(
    201,
    JSON.stringify({ id: "att_2", mimeType: "text/plain", name: "", sizeBytes: 1, sha256: SHA256_FIXTURE, status: "stored" }),
    { "Content-Type": "application/json" },
  );
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  await client.uploadAttachment({
    bytes: new Uint8Array([7]),
    mimeType: "text/plain",
    sha256: SHA256_FIXTURE,
    conversationId: "conv_1",
    liveGuardToken: "tok",
  });
  assert.equal(seen[0]!.headers["X-SuperLink-Attachment-Name"], undefined);
});

test("uploadAttachment non-2xx maps to HubError carrying only status + title, leaking no secret", async () => {
  const { fetch } = fakeFetchRaw(403, JSON.stringify({ status: 403, title: "Forbidden" }), { "Content-Type": "application/json" });
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  await assert.rejects(
    () =>
      client.uploadAttachment({
        bytes: new Uint8Array([1]),
        mimeType: "text/plain",
        sha256: SHA256_FIXTURE,
        conversationId: "conv_1",
        liveGuardToken: "super-secret-live-guard-token",
      }),
    (e: unknown) => {
      assert.ok(e instanceof HubError);
      assert.equal(e.status, 403);
      assert.equal(e.title, "Forbidden");
      const dump = JSON.stringify({ msg: e.message, title: e.title }) + String(e.stack ?? "");
      assert.ok(!dump.includes(BEARER));
      assert.ok(!dump.includes("super-secret-live-guard-token"));
      return true;
    },
  );
});

test("uploadAttachment without any bearer fails closed with HubError 401 and issues no request", async () => {
  const { fetch, seen } = fakeFetchRaw(200, "{}");
  const client = new HubClient({ baseUrl: BASE, fetch });
  await assert.rejects(
    () =>
      client.uploadAttachment({
        bytes: new Uint8Array([1]),
        mimeType: "text/plain",
        sha256: SHA256_FIXTURE,
        conversationId: "conv_1",
        liveGuardToken: "tok",
      }),
    (e: unknown) => e instanceof HubError && e.status === 401,
  );
  assert.equal(seen.length, 0, "must not even issue the request");
});

test("downloadAttachment GETs /v1/attachments/{id} with bearer and parses raw bytes + Content-Type/Content-Length", async () => {
  const bytes = new Uint8Array([9, 8, 7, 6]);
  const { fetch, seen } = fakeFetchRaw(200, bytes, { "Content-Type": "image/png", "Content-Length": String(bytes.length) });
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  const res = await client.downloadAttachment("att_1");

  assert.deepEqual(res.bytes, bytes);
  assert.equal(res.mimeType, "image/png");
  assert.equal(res.sizeBytes, 4);

  const call = seen[0]!;
  assert.equal(call.method, "GET");
  assert.equal(call.url, `${BASE}/v1/attachments/att_1`);
  assert.equal(call.headers["Authorization"], `Bearer ${BEARER}`);
  assert.equal(call.body, undefined);
});

test("downloadAttachment rejects a path id outside the allowlist before any request", async () => {
  const { fetch, seen } = fakeFetchRaw(200, new Uint8Array());
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  await assert.rejects(
    () => client.downloadAttachment(".."),
    (e: unknown) => e instanceof HubError && e.status === 0 && e.title === "invalid path identifier",
  );
  assert.equal(seen.length, 0);
});

test("downloadAttachment non-2xx maps to HubError carrying only status + title", async () => {
  const { fetch } = fakeFetchRaw(404, JSON.stringify({ status: 404, title: "Not Found" }), { "Content-Type": "application/json" });
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  await assert.rejects(
    () => client.downloadAttachment("att_missing"),
    (e: unknown) => e instanceof HubError && e.status === 404 && e.title === "Not Found",
  );
});

test("uploadPeerAttachment POSTs /v1/peer-attachments with the exact ADR-009 metadata headers, raw body, and a correctly-signed peer-auth header set", async () => {
  const { fetch, seen } = fakeFetchRaw(
    201,
    JSON.stringify({ id: "att_3", mimeType: "image/png", name: "pic.png", sizeBytes: 3, sha256: SHA256_FIXTURE, status: "stored" }),
    { "Content-Type": "application/json" },
  );
  const client = new HubClient({ baseUrl: BASE, fetch });
  const { publicKey, privateKey } = ed25519FromSeed(new Uint8Array(32).fill(3));
  const bytes = new Uint8Array([1, 2, 3]);
  const fixedNowMs = 1_700_000_000_000;

  const res = await client.uploadPeerAttachment({
    bytes,
    mimeType: "image/png",
    name: "pic.png",
    sha256: SHA256_FIXTURE,
    conversationId: "conv_1",
    peerId: "peer-abc",
    privateKey,
    now: () => fixedNowMs,
  });

  assert.equal(res.id, "att_3");

  const call = seen[0]!;
  assert.equal(call.method, "POST");
  assert.equal(call.url, `${BASE}/v1/peer-attachments`);
  assert.equal(call.body, bytes, "the raw bytes must be sent verbatim as the body, never JSON-wrapped");
  assert.equal(call.headers["Authorization"], undefined, "peer attachments never carry an owner bearer");
  assert.equal(call.headers["X-SuperLink-Peer-Id"], "peer-abc");
  assert.equal(call.headers["X-SuperLink-Timestamp"], "1700000000");
  assert.equal(call.headers["X-SuperLink-Attachment-Conversation-Id"], "conv_1");
  assert.equal(call.headers["X-SuperLink-Attachment-Mime-Type"], "image/png");
  assert.equal(call.headers["X-SuperLink-Attachment-Name"], "pic.png");
  assert.equal(call.headers["X-SuperLink-Attachment-Sha256"], SHA256_FIXTURE);

  const expectedMsg = peerAttachmentAuthMessage(
    "peer-abc",
    "POST",
    "/v1/peer-attachments",
    "",
    Buffer.from(SHA256_FIXTURE, "hex"),
    1_700_000_000,
  );
  const expectedSig = Buffer.from(sign(privateKey, expectedMsg)).toString("base64");
  assert.equal(call.headers["X-SuperLink-Signature"], expectedSig);
  assert.equal(verify(publicKey, expectedMsg, Buffer.from(call.headers["X-SuperLink-Signature"]!, "base64")), true);
});

test("uploadPeerAttachment omits the name header when no name is supplied", async () => {
  const { fetch, seen } = fakeFetchRaw(
    201,
    JSON.stringify({ id: "att_4", mimeType: "text/plain", name: "", sizeBytes: 1, sha256: SHA256_FIXTURE, status: "stored" }),
    { "Content-Type": "application/json" },
  );
  const client = new HubClient({ baseUrl: BASE, fetch });
  const { privateKey } = ed25519FromSeed(new Uint8Array(32).fill(4));
  await client.uploadPeerAttachment({
    bytes: new Uint8Array([7]),
    mimeType: "text/plain",
    sha256: SHA256_FIXTURE,
    conversationId: "conv_1",
    peerId: "peer-abc",
    privateKey,
  });
  assert.equal(seen[0]!.headers["X-SuperLink-Attachment-Name"], undefined);
});

test("uploadPeerAttachment floors a sub-second clock to whole unix seconds for both the header and the signed message", async () => {
  const { fetch, seen } = fakeFetchRaw(
    201,
    JSON.stringify({ id: "att_5", mimeType: "text/plain", name: "", sizeBytes: 1, sha256: SHA256_FIXTURE, status: "stored" }),
    { "Content-Type": "application/json" },
  );
  const client = new HubClient({ baseUrl: BASE, fetch });
  const { privateKey } = ed25519FromSeed(new Uint8Array(32).fill(5));
  await client.uploadPeerAttachment({
    bytes: new Uint8Array([1]),
    mimeType: "text/plain",
    sha256: SHA256_FIXTURE,
    conversationId: "conv_1",
    peerId: "peer-abc",
    privateKey,
    now: () => 1_700_000_000_999,
  });
  assert.equal(seen[0]!.headers["X-SuperLink-Timestamp"], "1700000000");
});

test("uploadPeerAttachment non-2xx maps to HubError carrying only status + title, leaking no secret", async () => {
  const { fetch } = fakeFetchRaw(403, JSON.stringify({ status: 403, title: "Forbidden" }), { "Content-Type": "application/json" });
  const client = new HubClient({ baseUrl: BASE, fetch });
  const { privateKey } = ed25519FromSeed(new Uint8Array(32).fill(6));
  await assert.rejects(
    () =>
      client.uploadPeerAttachment({
        bytes: new Uint8Array([1]),
        mimeType: "text/plain",
        sha256: SHA256_FIXTURE,
        conversationId: "conv_1",
        peerId: "peer-abc",
        privateKey,
      }),
    (e: unknown) => {
      assert.ok(e instanceof HubError);
      assert.equal(e.status, 403);
      assert.equal(e.title, "Forbidden");
      return true;
    },
  );
});

test("uploadPeerAttachment transport failure maps to HubError status 0 with no detail", async () => {
  const fetch: FetchLike = async () => {
    throw new Error("ECONNREFUSED to 10.0.0.1:443");
  };
  const client = new HubClient({ baseUrl: BASE, fetch });
  const { privateKey } = ed25519FromSeed(new Uint8Array(32).fill(7));
  await assert.rejects(
    () =>
      client.uploadPeerAttachment({
        bytes: new Uint8Array([1]),
        mimeType: "text/plain",
        sha256: SHA256_FIXTURE,
        conversationId: "conv_1",
        peerId: "peer-abc",
        privateKey,
      }),
    (e: unknown) => {
      assert.ok(e instanceof HubError);
      assert.equal(e.status, 0);
      assert.ok(!e.message.includes("10.0.0.1"));
      return true;
    },
  );
});

const EMPTY_BODY_SHA256_HEX = createHash("sha256").update(Buffer.alloc(0)).digest("hex");

test("downloadAttachmentAsPeer GETs /v1/attachments/{id} with a correctly-signed peer-auth header set and no owner bearer", async () => {
  const bytes = new Uint8Array([9, 8, 7, 6]);
  const { fetch, seen } = fakeFetchRaw(200, bytes, { "Content-Type": "image/png", "Content-Length": String(bytes.length) });
  const client = new HubClient({ baseUrl: BASE, fetch });
  const { publicKey, privateKey } = ed25519FromSeed(new Uint8Array(32).fill(8));
  const fixedNowMs = 1_700_000_000_000;

  const res = await client.downloadAttachmentAsPeer({
    id: "att_1",
    peerId: "peer-abc",
    privateKey,
    now: () => fixedNowMs,
  });

  assert.deepEqual(res.bytes, bytes);
  assert.equal(res.mimeType, "image/png");
  assert.equal(res.sizeBytes, 4);

  const call = seen[0]!;
  assert.equal(call.method, "GET");
  assert.equal(call.url, `${BASE}/v1/attachments/att_1`);
  assert.equal(call.body, undefined);
  assert.equal(call.headers["Authorization"], undefined, "peer downloads never carry an owner bearer");
  assert.equal(call.headers["X-SuperLink-Peer-Id"], "peer-abc");
  assert.equal(call.headers["X-SuperLink-Timestamp"], "1700000000");

  const expectedMsg = peerAttachmentAuthMessage(
    "peer-abc",
    "GET",
    "/v1/attachments/att_1",
    "",
    Buffer.from(EMPTY_BODY_SHA256_HEX, "hex"),
    1_700_000_000,
  );
  const expectedSig = Buffer.from(sign(privateKey, expectedMsg)).toString("base64");
  assert.equal(call.headers["X-SuperLink-Signature"], expectedSig);
  assert.equal(verify(publicKey, expectedMsg, Buffer.from(call.headers["X-SuperLink-Signature"]!, "base64")), true);
});

test("downloadAttachmentAsPeer rejects a path id outside the allowlist before any request", async () => {
  const { fetch, seen } = fakeFetchRaw(200, new Uint8Array());
  const client = new HubClient({ baseUrl: BASE, fetch });
  const { privateKey } = ed25519FromSeed(new Uint8Array(32).fill(9));
  await assert.rejects(
    () => client.downloadAttachmentAsPeer({ id: "..", peerId: "peer-abc", privateKey }),
    (e: unknown) => e instanceof HubError && e.status === 0 && e.title === "invalid path identifier",
  );
  assert.equal(seen.length, 0);
});

test("downloadAttachmentAsPeer non-2xx maps to HubError carrying only status + title", async () => {
  const { fetch } = fakeFetchRaw(404, JSON.stringify({ status: 404, title: "Not Found" }), { "Content-Type": "application/json" });
  const client = new HubClient({ baseUrl: BASE, fetch });
  const { privateKey } = ed25519FromSeed(new Uint8Array(32).fill(10));
  await assert.rejects(
    () => client.downloadAttachmentAsPeer({ id: "att_missing", peerId: "peer-abc", privateKey }),
    (e: unknown) => e instanceof HubError && e.status === 404 && e.title === "Not Found",
  );
});

test("downloadAttachmentAsPeer transport failure maps to HubError status 0 with no detail", async () => {
  const fetch: FetchLike = async () => {
    throw new Error("ECONNREFUSED to 10.0.0.1:443");
  };
  const client = new HubClient({ baseUrl: BASE, fetch });
  const { privateKey } = ed25519FromSeed(new Uint8Array(32).fill(11));
  await assert.rejects(
    () => client.downloadAttachmentAsPeer({ id: "att_1", peerId: "peer-abc", privateKey }),
    (e: unknown) => {
      assert.ok(e instanceof HubError);
      assert.equal(e.status, 0);
      assert.ok(!e.message.includes("10.0.0.1"));
      return true;
    },
  );
});

function flakyFetch(failures: number, code: string | undefined): { fetch: FetchLike; calls: { n: number } } {
  const calls = { n: 0 };
  const fetch: FetchLike = async () => {
    calls.n += 1;
    if (calls.n <= failures) {
      const err = new TypeError("fetch failed");
      if (code !== undefined) (err as { cause?: unknown }).cause = { code };
      throw err;
    }
    return new Response(JSON.stringify({ peerId: "p", messages: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetch, calls };
}

test("GET retries transient transport failures and then succeeds", async () => {
  const { fetch, calls } = flakyFetch(2, "ECONNRESET");
  const client = new HubClient({ baseUrl: "https://hub.example.com", fetch, bearer: "b", retryDelaysMs: [0, 0] });
  const res = await client.listMessages("conv_1");
  assert.equal(res.peerId, "p");
  assert.equal(calls.n, 3);
});

test("GET gives up after the retry budget with HubError status 0", async () => {
  const { fetch, calls } = flakyFetch(99, "ECONNRESET");
  const client = new HubClient({ baseUrl: "https://hub.example.com", fetch, bearer: "b", retryDelaysMs: [0, 0] });
  await assert.rejects(
    () => client.listMessages("conv_1"),
    (e: unknown) => e instanceof HubError && e.status === 0,
  );
  assert.equal(calls.n, 3, "1 attempt + 2 retries");
});

test("POST is retried only for pre-send failures (connection refused), never for ambiguous resets", async () => {
  const refused = flakyFetch(1, "ECONNREFUSED");
  const c1 = new HubClient({ baseUrl: "https://hub.example.com", fetch: refused.fetch, bearer: "b", retryDelaysMs: [0] });
  await c1.mintInvite({} as never);
  assert.equal(refused.calls.n, 2);

  const reset = flakyFetch(1, "ECONNRESET");
  const c2 = new HubClient({ baseUrl: "https://hub.example.com", fetch: reset.fetch, bearer: "b", retryDelaysMs: [0, 0] });
  await assert.rejects(
    () => c2.mintInvite({} as never),
    (e: unknown) => e instanceof HubError && e.status === 0,
  );
  assert.equal(reset.calls.n, 1, "a reset POST may have reached the Hub — must not be replayed");
});

test("HTTP error responses are never retried", async () => {
  let n = 0;
  const fetch: FetchLike = async () => {
    n += 1;
    return new Response(JSON.stringify({ title: "busy", reason: "max_concurrent_turns" }), {
      status: 429,
      headers: { "Content-Type": "application/problem+json" },
    });
  };
  const client = new HubClient({ baseUrl: "https://hub.example.com", fetch, bearer: "b", retryDelaysMs: [0, 0] });
  await assert.rejects(() => client.listMessages("conv_1"), (e: unknown) => e instanceof HubError && e.status === 429);
  assert.equal(n, 1);
});

test("claimSkillCommands refuses to ask the Hub without an owner key", async () => {
  const { fetch, seen } = fakeFetch(200, { commands: [] });
  const client = new HubClient({ baseUrl: BASE, bearer: "tok", fetch });
  await assert.rejects(() => client.claimSkillCommands("claude"), (e: unknown) => e instanceof HubError && e.status === 0);
  assert.equal(seen.length, 0);
});

test("a guarded claim is not retried after the request may have reached the Hub", async () => {
  const guards: string[] = [];
  let n = 0;
  const fetch: FetchLike = async (_url, init) => {
    n += 1;
    guards.push((init.headers as Record<string, string>)["X-SuperLink-Live-Guard"] ?? "");
    const err = new TypeError("fetch failed");
    (err as { cause?: unknown }).cause = { code: "ECONNRESET" };
    throw err;
  };
  const client = new HubClient({
    baseUrl: BASE,
    bearer: "tok",
    fetch,
    retryDelaysMs: [0, 0],
    guard: () => `proof-${guards.length + 1}`,
  });
  await assert.rejects(() => client.claimSkillCommands("claude"), (e: unknown) => e instanceof HubError && e.status === 0);
  assert.equal(n, 1);
  assert.deepEqual(guards, ["proof-1"]);
});

test("a guarded claim mints a fresh proof when the connection never opened", async () => {
  const guards: string[] = [];
  let n = 0;
  const fetch: FetchLike = async (_url, init) => {
    n += 1;
    guards.push((init.headers as Record<string, string>)["X-SuperLink-Live-Guard"] ?? "");
    if (n === 1) {
      const err = new TypeError("fetch failed");
      (err as { cause?: unknown }).cause = { code: "ECONNREFUSED" };
      throw err;
    }
    return new Response(JSON.stringify({ commands: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const client = new HubClient({
    baseUrl: BASE,
    bearer: "tok",
    fetch,
    retryDelaysMs: [0],
    guard: () => `proof-${n + 1}`,
  });
  await client.claimSkillCommands("claude");
  assert.equal(n, 2);
  assert.deepEqual(guards, ["proof-1", "proof-2"]);
});

test("claimSkillCommands and finishSkillCommand carry a skill.exec proof", async () => {
  const { fetch, seen } = fakeFetch(200, { commands: [] });
  const identity = ownerIdentityFromSeed(new Uint8Array(32).fill(3));
  const signer = new LiveGuardSigner({ signer: identity, now: () => 1_700_000_000_000 });
  const client = new HubClient({
    baseUrl: BASE,
    bearer: "tok",
    fetch,
    guard: (action, resource) => signer.mint(action as GuardAction, resource).token,
  });
  await client.claimSkillCommands("claude");
  assert.equal(seen[0]!.url, `${BASE}/v1/skill-commands/pending?runtime=claude`);
  assert.equal(typeof seen[0]!.headers["X-SuperLink-Live-Guard"], "string");
  assert.ok(seen[0]!.headers["X-SuperLink-Live-Guard"]!.length > 20);
  await client.finishSkillCommand("cmd_1", true, "written", "hello");
  const body = seen[1]!.body as { ok: boolean; message: string; content: string; liveGuard: { nonce: string; signature: string } };
  assert.equal(body.ok, true);
  assert.equal(body.message, "written");
  assert.equal(body.content, "hello");
  assert.equal(typeof body.liveGuard.nonce, "string");
  assert.equal(typeof body.liveGuard.signature, "string");
  assert.equal(seen[1]!.headers["X-SuperLink-Live-Guard"], undefined);
});

test("reportOwnerAgents signs agents.report over the runtime and sorted ids", async () => {
  const { fetch, seen } = fakeFetch(200, { count: 2 });
  const identity = ownerIdentityFromSeed(new Uint8Array(32).fill(4));
  const signer = new LiveGuardSigner({ signer: identity, now: () => 1_700_000_000_000 });
  let signed: { action: string; resource: string } | undefined;
  const client = new HubClient({
    baseUrl: BASE,
    bearer: "tok",
    fetch,
    guard: (action, resource) => {
      signed = { action, resource };
      return signer.mint(action as GuardAction, resource).token;
    },
  });
  await client.reportOwnerAgents([
    { id: "Superuser", name: "B" },
    { id: "Main", name: "A" },
    { id: "main", name: "dup" },
  ]);
  assert.equal(signed?.action, "agents.report");
  assert.equal(signed?.resource, createHash("sha256").update("openclaw\nmain\nsuperuser").digest("hex"));
  const body = seen[0]!.body as { runtime?: string; agents: unknown[]; liveGuard: { nonce: string; signature: string } };
  assert.equal(body.runtime, undefined);
  assert.equal(body.agents.length, 3);
  assert.equal(typeof body.liveGuard.nonce, "string");
  assert.equal(typeof body.liveGuard.signature, "string");
  await client.reportOwnerAgents([], "claude");
  assert.equal(signed?.resource, createHash("sha256").update("claude").digest("hex"));
  await assert.rejects(
    () => new HubClient({ baseUrl: BASE, bearer: "tok", fetch }).reportOwnerAgents([]),
    /owner key is required to report agents/,
  );
});
