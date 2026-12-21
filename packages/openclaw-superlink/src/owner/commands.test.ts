import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { HubClient, type FetchLike } from "../hub-client/client.js";
import { OwnerCommands } from "./commands.js";
import { LiveGuardSigner } from "./guard.js";
import { ownerIdentityFromSeed } from "./identity.js";
import { verify } from "../crypto/keys.js";
import { approvalMessage, guardMessage } from "../crypto/messages.js";

const BASE = "https://hub.example.com";
const BEARER = "owner-bearer-secret";
const identity = ownerIdentityFromSeed(new Uint8Array(32).fill(3));

interface Captured {
  url: string;
  method: string;
  body: any;
}

function fakeFetchSeq(responses: { status: number; body: unknown }[]): { fetch: FetchLike; seen: Captured[] } {
  const seen: Captured[] = [];
  let i = 0;
  const fetch: FetchLike = async (url, init) => {
    seen.push({
      url,
      method: init.method ?? "GET",
      body: init.body === undefined ? undefined : JSON.parse(init.body as string),
    });
    const r = responses[i++] ?? { status: 200, body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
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

function wire(responses: { status: number; body: unknown }[], now = 5_000): { cmds: OwnerCommands; seen: Captured[] } {
  const { fetch, seen } = fakeFetchSeq(responses);
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  const guard = new LiveGuardSigner({ signer: identity, randomBytes: counterRandom(), now: () => now });
  return { cmds: new OwnerCommands({ client, identity, guard }), seen };
}

test("invite POSTs /v1/invites with a peer.invite live-guard bound to the label", async () => {
  const { cmds, seen } = wire([
    { status: 201, body: { inviteId: "inv-1", token: "ONE-TIME-TOKEN", scope: "peer.invite", label: "laptop", expiresAt: "2026-10-22T09:00:00Z" } },
  ]);
  const res = await cmds.invite("laptop");
  assert.equal(res.token, "ONE-TIME-TOKEN");

  const call = seen[0]!;
  assert.equal(call.method, "POST");
  assert.equal(call.url, `${BASE}/v1/invites`);
  assert.equal(call.body.label, "laptop");

  const lg = call.body.liveGuard;
  assert.equal(lg.issuedAt, 5);
  const nonce = new Uint8Array(Buffer.from(lg.nonce, "base64url"));
  const msg = guardMessage("peer.invite", createHash("sha256").update("laptop").digest("hex"), nonce, lg.issuedAt);
  assert.ok(verify(identity.publicKey, msg, new Uint8Array(Buffer.from(lg.signature, "base64url"))));
});

const PAIRING = {
  pairingId: "pair-1",
  inviteId: "inv-9",
  peerId: "peer-1",
  state: "pending_a_approval",
  ownerAFingerprint: identity.fingerprint,
  peerBFingerprint: "B-FP-1234",
  verificationNonceHash: "abc123def456",
  expiresAt: "2026-10-22T10:30:45Z",
  createdAt: "2026-10-22T08:00:00Z",
};

test("approve builds the OWNER_A approvalMessage signature with integer expiresAt + pairing.approve guard", async () => {
  const { cmds, seen } = wire(
    [
      { status: 200, body: PAIRING },
      { status: 200, body: { peerId: "peer-1", status: "active", scope: "s", allowedKinds: [] } },
    ],
    9_000,
  );
  await cmds.approve({ pairingId: "pair-1", expectedBFingerprint: "B-FP-1234" });

  assert.equal(seen[0]!.url, `${BASE}/v1/pairings/pair-1`);
  const call = seen[1]!;
  assert.equal(call.url, `${BASE}/v1/pairings/pair-1/approve-owner`);
  assert.equal(call.body.expectedBFingerprint, "B-FP-1234");

  const expiresAtUnix = Math.floor(Date.parse(PAIRING.expiresAt) / 1000);
  assert.ok(Number.isInteger(expiresAtUnix));
  const approval = approvalMessage({
    pairingId: "pair-1",
    inviteId: "inv-9",
    ownerAFingerprint: identity.fingerprint,
    peerBFingerprint: "B-FP-1234",
    verificationNonceHashHex: "abc123def456",
    expiresAtUnix,
    side: "OWNER_A",
  });
  assert.ok(
    verify(identity.publicKey, approval, new Uint8Array(Buffer.from(call.body.signature, "base64"))),
    "approval signature must verify over the OWNER_A message (base64 std)",
  );

  const lg = call.body.liveGuard;
  const gmsg = guardMessage("pairing.approve", "pair-1", new Uint8Array(Buffer.from(lg.nonce, "base64url")), lg.issuedAt);
  assert.ok(verify(identity.publicKey, gmsg, new Uint8Array(Buffer.from(lg.signature, "base64url"))));
});

test("approve refuses (no approve request) when Hub B fingerprint != owner-confirmed value", async () => {
  const { cmds, seen } = wire([{ status: 200, body: { ...PAIRING, peerBFingerprint: "HUB-DIFFERENT" } }]);
  await assert.rejects(() => cmds.approve({ pairingId: "pair-1", expectedBFingerprint: "OWNER-CONFIRMED" }), /fingerprint/);
  assert.equal(seen.length, 1, "must only read the pairing, never POST approve-owner");
});

test("approve refuses when the pairing's owner-A fingerprint is not this identity", async () => {
  const { cmds, seen } = wire([{ status: 200, body: { ...PAIRING, ownerAFingerprint: "SOMEONE-ELSE" } }]);
  await assert.rejects(() => cmds.approve({ pairingId: "pair-1", expectedBFingerprint: "B-FP-1234" }), /owner-A/);
  assert.equal(seen.length, 1);
});

test("downloadAttachment delegates to client.downloadAttachment and returns its bytes/mimeType/sizeBytes", async () => {
  const seen: Captured[] = [];
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url, method: init.method ?? "GET", body: init.body });
    return new Response(bytes, { status: 200, headers: { "Content-Type": "image/png" } });
  };
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: BEARER });
  const guard = new LiveGuardSigner({ signer: identity, randomBytes: counterRandom(), now: () => 5_000 });
  const cmds = new OwnerCommands({ client, identity, guard });

  const result = await cmds.downloadAttachment("att-1");

  assert.equal(seen[0]!.url, `${BASE}/v1/attachments/att-1`);
  assert.equal(seen[0]!.method, "GET");
  assert.equal(seen[0]!.body, undefined, "download is a GET with no body");
  assert.deepEqual(result.bytes, bytes);
  assert.equal(result.mimeType, "image/png");
  assert.equal(result.sizeBytes, 4);
});

test("reject and revoke hit the right routes with the reason", async () => {
  const r = wire([{ status: 200, body: { status: "ok" } }]);
  await r.cmds.reject("pair-7", "spam");
  assert.equal(r.seen[0]!.url, `${BASE}/v1/pairings/pair-7/reject`);
  assert.equal(r.seen[0]!.body.reason, "spam");
  assert.ok(r.seen[0]!.body.liveGuard);

  const v = wire([{ status: 200, body: { status: "ok" } }]);
  await v.cmds.revoke("peer-7", "lost device");
  assert.equal(v.seen[0]!.url, `${BASE}/v1/peers/peer-7/revoke`);
  assert.equal(v.seen[0]!.body.reason, "lost device");
  assert.ok(v.seen[0]!.body.liveGuard);
});
