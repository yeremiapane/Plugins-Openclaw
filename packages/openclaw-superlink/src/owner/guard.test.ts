import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveGuardSigner, MIN_NONCE_BYTES } from "./guard.js";
import { ownerIdentityFromSeed } from "./identity.js";
import { verify } from "../crypto/keys.js";
import { encodeGuardToken, guardMessage } from "../crypto/messages.js";

const identity = ownerIdentityFromSeed(new Uint8Array(32).fill(7));

function counterRandom(): (n: number) => Uint8Array {
  let c = 1;
  return (n) => {
    const b = new Uint8Array(n);
    b[0] = c++;
    return b;
  };
}

test("mint signs guardMessage, floors issuedAt, and cross-checks the base64url-raw token", () => {
  const signer = new LiveGuardSigner({
    signer: identity,
    randomBytes: counterRandom(),
    now: () => 1_700_000_123_456,
  });
  const lg = signer.mint("peer.invite", "");

  assert.equal(lg.proof.issuedAt, 1_700_000_123);

  const nonce = new Uint8Array(Buffer.from(lg.proof.nonce, "base64url"));
  assert.ok(nonce.length >= MIN_NONCE_BYTES);

  const msg = guardMessage("peer.invite", "", nonce, lg.proof.issuedAt);
  const sig = new Uint8Array(Buffer.from(lg.proof.signature, "base64url"));
  assert.ok(verify(identity.publicKey, msg, sig), "guard signature must verify over guardMessage bytes");

  assert.equal(lg.token, encodeGuardToken(lg.proof));
  assert.deepEqual(JSON.parse(Buffer.from(lg.token, "base64url").toString("utf8")), lg.proof);
});

test("every mint draws a fresh nonce — no replay across calls", () => {
  const signer = new LiveGuardSigner({ signer: identity, randomBytes: counterRandom(), now: () => 1000 });
  const a = signer.mint("conversation.initiate", "peer-1");
  const b = signer.mint("conversation.initiate", "peer-1");
  assert.notEqual(a.proof.nonce, b.proof.nonce);
  assert.notEqual(a.proof.signature, b.proof.signature);
});

test("nonceBytes below the 16-byte floor is rejected at construction", () => {
  assert.throws(() => new LiveGuardSigner({ signer: identity, nonceBytes: 8 }), /nonce/);
});

test("a nonce source returning too few bytes fails closed at mint time", () => {
  const signer = new LiveGuardSigner({ signer: identity, randomBytes: () => new Uint8Array(4), now: () => 0 });
  assert.throws(() => signer.mint("peer.invite", ""), /nonce/);
});
