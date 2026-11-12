// Shared Go/TS vectors detect signed-message layout drift.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ed25519FromSeed, sign } from "./keys.js";
import {
  approvalMessage,
  deriveSAS,
  encodeGuardToken,
  fingerprint,
  guardMessage,
  hashToken,
  peerAuthMessage,
  popMessage,
  type ActorSide,
  type GuardAction,
} from "./messages.js";

const VECTORS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "tests",
  "contract",
  "vectors",
);

function loadVector<T>(name: string): T {
  return JSON.parse(readFileSync(join(VECTORS_DIR, name), "utf8")) as T;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const fromHex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "hex"));

interface EnrollmentVectors {
  pop: {
    token: string;
    tokenHashHex: string;
    peerSeedHex: string;
    peerPublicKeyHex: string;
    messageHex: string;
    signatureHex: string;
  };
  approval: {
    pairingId: string;
    inviteId: string;
    ownerASeedHex: string;
    ownerAPublicKeyHex: string;
    ownerAFingerprint: string;
    peerBSeedHex: string;
    peerBPublicKeyHex: string;
    peerBFingerprint: string;
    verificationNonceHashHex: string;
    expiresAtUnix: number;
    ownerA: { side: ActorSide; messageHex: string; signatureHex: string };
    ownerB: { side: ActorSide; messageHex: string; signatureHex: string };
  };
  peerAuth: {
    peerId: string;
    nonceHex: string;
    peerSeedHex: string;
    peerPublicKeyHex: string;
    messageHex: string;
    signatureHex: string;
  };
  fingerprint: { publicKeyHex: string; fingerprint: string };
  sas: { pubAHex: string; pubBHex: string; nonceHex: string; sas: string };
}

interface LiveGuardVectors {
  cases: Array<{
    action: GuardAction;
    resourceId: string;
    nonceHex: string;
    issuedAtUnix: number;
    ownerSeedHex: string;
    ownerPublicKeyHex: string;
    messageHex: string;
    signatureHex: string;
    guardProof: { nonce: string; issuedAt: number; signature: string };
    guardToken: string;
  }>;
}

const enrollment = loadVector<EnrollmentVectors>("enrollment.json");
const liveguard = loadVector<LiveGuardVectors>("liveguard.json");

test("contract: popMessage + signature match the Go vector byte-for-byte", () => {
  const { publicKey, privateKey } = ed25519FromSeed(fromHex(enrollment.pop.peerSeedHex));
  assert.equal(hex(publicKey), enrollment.pop.peerPublicKeyHex);

  const tokenHash = hashToken(enrollment.pop.token);
  assert.equal(hex(tokenHash), enrollment.pop.tokenHashHex);

  const msg = popMessage(tokenHash, publicKey);
  assert.equal(hex(msg), enrollment.pop.messageHex);

  // Ed25519 signatures must match the Go output byte-for-byte.
  assert.equal(hex(sign(privateKey, msg)), enrollment.pop.signatureHex);
});

test("contract: approvalMessage + signatures match the Go vector for both sides", () => {
  const a = enrollment.approval;
  const ownerA = ed25519FromSeed(fromHex(a.ownerASeedHex));
  assert.equal(hex(ownerA.publicKey), a.ownerAPublicKeyHex);
  assert.equal(fingerprint(ownerA.publicKey), a.ownerAFingerprint);

  const peerB = ed25519FromSeed(fromHex(a.peerBSeedHex));
  assert.equal(hex(peerB.publicKey), a.peerBPublicKeyHex);
  assert.equal(fingerprint(peerB.publicKey), a.peerBFingerprint);

  const base = {
    pairingId: a.pairingId,
    inviteId: a.inviteId,
    ownerAFingerprint: a.ownerAFingerprint,
    peerBFingerprint: a.peerBFingerprint,
    verificationNonceHashHex: a.verificationNonceHashHex,
    expiresAtUnix: a.expiresAtUnix,
  };

  const msgA = approvalMessage({ ...base, side: "OWNER_A" });
  assert.equal(hex(msgA), a.ownerA.messageHex);
  assert.equal(hex(sign(ownerA.privateKey, msgA)), a.ownerA.signatureHex);

  const msgB = approvalMessage({ ...base, side: "OWNER_B" });
  assert.equal(hex(msgB), a.ownerB.messageHex);
  assert.equal(hex(sign(peerB.privateKey, msgB)), a.ownerB.signatureHex);
});

test("contract: peerAuthMessage + signature match the Go vector", () => {
  const pa = enrollment.peerAuth;
  const { publicKey, privateKey } = ed25519FromSeed(fromHex(pa.peerSeedHex));
  assert.equal(hex(publicKey), pa.peerPublicKeyHex);

  const msg = peerAuthMessage(pa.peerId, fromHex(pa.nonceHex));
  assert.equal(hex(msg), pa.messageHex);
  assert.equal(hex(sign(privateKey, msg)), pa.signatureHex);
});

test("contract: fingerprint matches the Go vector", () => {
  assert.equal(fingerprint(fromHex(enrollment.fingerprint.publicKeyHex)), enrollment.fingerprint.fingerprint);
});

test("contract: deriveSAS matches the Go vector and is key-order independent", () => {
  const s = enrollment.sas;
  const a = fromHex(s.pubAHex);
  const b = fromHex(s.pubBHex);
  const nonce = fromHex(s.nonceHex);
  assert.equal(deriveSAS(a, b, nonce), s.sas);
  assert.equal(deriveSAS(b, a, nonce), s.sas);
});

test("contract: guardMessage + signature + encodeGuardToken match the Go vector for every action", () => {
  assert.ok(liveguard.cases.length >= 3, "expected one vector per guarded action");
  for (const c of liveguard.cases) {
    const { publicKey, privateKey } = ed25519FromSeed(fromHex(c.ownerSeedHex));
    assert.equal(hex(publicKey), c.ownerPublicKeyHex, `${c.action}: pubkey`);

    const nonce = fromHex(c.nonceHex);
    const msg = guardMessage(c.action, c.resourceId, nonce, c.issuedAtUnix);
    assert.equal(hex(msg), c.messageHex, `${c.action}: message`);
    assert.equal(hex(sign(privateKey, msg)), c.signatureHex, `${c.action}: signature`);

    assert.equal(encodeGuardToken(c.guardProof), c.guardToken, `${c.action}: guardToken`);
  }
});
