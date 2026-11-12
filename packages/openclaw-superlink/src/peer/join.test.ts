import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { ed25519FromSeed, verify } from "../crypto/keys.js";
import { approvalMessage, fingerprint, hashToken, popMessage } from "../crypto/messages.js";
import { HubClient, type FetchLike } from "../hub-client/client.js";
import { PeerIdentityStore } from "./identity.js";
import { joinPairing } from "./join.js";

const SEED = new Uint8Array(32).fill(3);
const TOKEN = "invite-token-abc.def";
const HUB = "https://hub.example.com";
const OWNER_A_FP = "AAAA:BBBB:CCCC";
const EXPIRES = "2026-10-23T12:00:00Z";
const NONCE_HASH = "a1b2c3d4";

interface Seen {
  url: string;
  body: Record<string, unknown>;
}

function hubFor(seen: Seen[], peerBFingerprint: string): HubClient {
  const fetch: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    seen.push({ url, body });
    if (url.endsWith("/v1/enroll/redeem")) {
      return json(201, {
        pairingId: "pair-1",
        peerId: "peer-1",
        ownerAFingerprint: OWNER_A_FP,
        peerBFingerprint,
        verificationNonce: "nonce-b64url",
        sas: "ABCD-EFGH",
        inviteId: "inv-1",
        pairingExpiresAt: EXPIRES,
        verificationNonceHash: NONCE_HASH,
        state: "pending_b_approval",
      });
    }
    if (url.endsWith("/approve-local")) return json(200, { status: "ok" });
    throw new Error(`unexpected url ${url}`);
  };
  return new HubClient({ baseUrl: HUB, fetch });
}

function json(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function tmpStore(): { store: PeerIdentityStore; dir: string } {
  const dir = mkdtempSync(pathJoin(tmpdir(), "superlink-join-"));
  return { store: new PeerIdentityStore(dir), dir };
}

test("join builds the correct PoP + OWNER_B approval signatures and endpoints, then persists", async () => {
  const pair = ed25519FromSeed(SEED);
  const seen: Seen[] = [];
  const hub = hubFor(seen, fingerprint(pair.publicKey));
  const { store, dir } = tmpStore();
  try {
    const res = await joinPairing(
      { token: TOKEN, hubBaseUrl: HUB },
      { hub, store, confirm: () => true, keyPairFactory: () => pair },
    );
    assert.equal(res.approved, true);
    assert.equal(res.peerId, "peer-1");

    const redeem = seen[0]!;
    assert.ok(redeem.url.endsWith("/v1/enroll/redeem"));
    assert.equal(redeem.body["peerPublicKey"], Buffer.from(pair.publicKey).toString("base64"));
    const proof = new Uint8Array(Buffer.from(redeem.body["proof"] as string, "base64"));
    assert.ok(
      verify(pair.publicKey, popMessage(hashToken(TOKEN), pair.publicKey), proof),
      "PoP must verify",
    );

    const approve = seen[1]!;
    assert.ok(approve.url.endsWith("/v1/pairings/pair-1/approve-local"));
    assert.equal(approve.body["expectedAFingerprint"], OWNER_A_FP);
    const sig = new Uint8Array(Buffer.from(approve.body["signature"] as string, "base64"));
    const expected = approvalMessage({
      pairingId: "pair-1",
      inviteId: "inv-1",
      ownerAFingerprint: OWNER_A_FP,
      peerBFingerprint: fingerprint(pair.publicKey),
      verificationNonceHashHex: NONCE_HASH,
      expiresAtUnix: Math.floor(Date.parse(EXPIRES) / 1000),
      side: "OWNER_B",
    });
    assert.ok(verify(pair.publicKey, expected, sig), "OWNER_B approval must verify");

    assert.ok(store.hasKey());
    assert.deepEqual(store.loadMetadata(), {
      hubBaseUrl: HUB,
      peerId: "peer-1",
      pairingId: "pair-1",
      ownerAFingerprint: OWNER_A_FP,
      state: "pending_b_approval",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("join refuses to approve (and persist) without explicit confirmation", async () => {
  const pair = ed25519FromSeed(SEED);
  const seen: Seen[] = [];
  const hub = hubFor(seen, fingerprint(pair.publicKey));
  const { store, dir } = tmpStore();
  try {
    const res = await joinPairing(
      { token: TOKEN, hubBaseUrl: HUB },
      { hub, store, confirm: () => false, keyPairFactory: () => pair },
    );
    assert.equal(res.approved, false);
    assert.equal(seen.length, 1, "only redeem was called; approve-local was NOT");
    assert.ok(seen[0]!.url.endsWith("/v1/enroll/redeem"));
    assert.equal(store.hasKey(), false, "no identity persisted");
    assert.equal(store.loadMetadata(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("join fails closed when the Hub-returned peer fingerprint does not match our key", async () => {
  const pair = ed25519FromSeed(SEED);
  const seen: Seen[] = [];
  const hub = hubFor(seen, "WRONG:FINGERPRINT");
  const { store, dir } = tmpStore();
  try {
    await assert.rejects(
      () =>
        joinPairing(
          { token: TOKEN, hubBaseUrl: HUB },
          { hub, store, confirm: () => true, keyPairFactory: () => pair },
        ),
      /fingerprint mismatch/,
    );
    assert.equal(seen.length, 1, "redeem only; never reached approve-local");
    assert.equal(existsSync(store.keyPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("display callback receives SAS + fingerprints for OOB verification", async () => {
  const pair = ed25519FromSeed(SEED);
  const hub = hubFor([], fingerprint(pair.publicKey));
  const { store, dir } = tmpStore();
  try {
    let shown: { sas: string; ownerAFingerprint: string } | null = null;
    await joinPairing(
      { token: TOKEN, hubBaseUrl: HUB },
      {
        hub,
        store,
        confirm: () => false,
        display: (v) => {
          shown = { sas: v.sas, ownerAFingerprint: v.ownerAFingerprint };
        },
        keyPairFactory: () => pair,
      },
    );
    assert.deepEqual(shown, { sas: "ABCD-EFGH", ownerAFingerprint: OWNER_A_FP });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
