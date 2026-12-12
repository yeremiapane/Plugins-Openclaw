import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ed25519FromSeed,
  exportRawPublicKey,
  generateEd25519,
  importRawPublicKey,
  loadPrivateKey,
  savePrivateKey,
  sign,
  verify,
} from "./keys.js";
import {
  approvalMessage,
  deriveSAS,
  encodeGuardToken,
  fingerprint,
  guardMessage,
  hashToken,
  peerAttachmentAuthMessage,
  peerAuthMessage,
  popMessage,
} from "./messages.js";

// Go Hub known-answer vectors pin byte-for-byte compatibility.
const SEED = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex");
const PUB_HEX = "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";
const PUBB_HEX = "29acbae141bccaf0b22e1a94d34d0bc7361e526d0bfe12c89794bc9322966dd7";
const NONCE16 = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
const NONCE32 = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex");
const TOKEN = "test-invite-token";
const TOKENHASH_HEX = "223f62cdba224529d381fa9e24a15aaf54d3220705c16df6446b2871aa940f1e";
const POP_HEX =
  "6f70656e636c61772d73757065726c696e6b3a706f703a76310a323233663632636462613232343532396433383166613965323461313561616635346433323230373035633136646636343436623238373161613934306631650a30336131303762666633636531306265316437306464313865373462633039393637653464363330396261353064356631646463383636343132353533316238";
const FINGERPRINT =
  "5647:5AA7:5463:474C:0285:DF5D:BF2B:CAB7:3DA6:5135:8839:E9B7:7481:B2EA:B107:708C";
const SAS = "GGR5-DESF-DEIQ-LWGM";
const PEERAUTH_HEX =
  "6f70656e636c61772d73757065726c696e6b3a706565722d617574683a76310a706565722d6162630a30303031303230333034303530363037303830393061306230633064306530663130313131323133313431353136313731383139316131623163316431653166";
const APPROVAL_A_HEX =
  "6f70656e636c61772d73757065726c696e6b3a617070726f76616c3a76310a706169722d3132330a696e762d3435360a414141413a424242420a434343433a444444440a323233663632636462613232343532396433383166613965323461313561616635346433323230373035633136646636343436623238373161613934306631650a313730303030303030300a4f574e45525f41";
const APPROVAL_B_HEX =
  "6f70656e636c61772d73757065726c696e6b3a617070726f76616c3a76310a706169722d3132330a696e762d3435360a414141413a424242420a434343433a444444440a323233663632636462613232343532396433383166613965323461313561616635346433323230373035633136646636343436623238373161613934306631650a313730303030303030300a4f574e45525f42";
const GUARDMSG_HEX =
  "6f70656e636c61772d73757065726c696e6b3a6c6976652d67756172643a76310a70616972696e672e617070726f76650a706169722d3132330a41414543417751464267634943516f4c4441304f44770a31373030303030303030";
const GUARDTOKEN =
  "eyJub25jZSI6IkFBRUNBd1FGQmdjSUNRb0xEQTBPRHciLCJpc3N1ZWRBdCI6MTcwMDAwMDAwMCwic2lnbmF0dXJlIjoiYzJsbiJ9";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

test("ed25519FromSeed reproduces the Hub's raw 32-byte public key", () => {
  const { publicKey } = ed25519FromSeed(SEED);
  assert.equal(publicKey.length, 32);
  assert.equal(hex(publicKey), PUB_HEX);
});

test("raw public key export round-trips through SPKI and JWK import", () => {
  const { publicKey, privateKey } = ed25519FromSeed(SEED);
  assert.equal(hex(exportRawPublicKey(privateKey)), PUB_HEX);
  const imported = importRawPublicKey(publicKey);
  assert.equal(hex(exportRawPublicKey(imported)), PUB_HEX);
});

test("fingerprint matches the Hub (uppercase hex grouped in 4s)", () => {
  assert.equal(fingerprint(Buffer.from(PUB_HEX, "hex")), FINGERPRINT);
});

test("hashToken is SHA-256 of the UTF-8 token string", () => {
  assert.equal(hex(hashToken(TOKEN)), TOKENHASH_HEX);
});

test("popMessage matches the Hub byte-for-byte (bytes and hex input)", () => {
  const pub = Buffer.from(PUB_HEX, "hex");
  assert.equal(hex(popMessage(hashToken(TOKEN), pub)), POP_HEX);
  assert.equal(hex(popMessage(TOKENHASH_HEX, pub)), POP_HEX);
});

test("deriveSAS matches the Hub and is key-order independent", () => {
  const a = Buffer.from(PUB_HEX, "hex");
  const b = Buffer.from(PUBB_HEX, "hex");
  assert.equal(deriveSAS(a, b, NONCE16), SAS);
  assert.equal(deriveSAS(b, a, NONCE16), SAS);
});

test("peerAuthMessage matches the Hub byte-for-byte", () => {
  assert.equal(hex(peerAuthMessage("peer-abc", NONCE32)), PEERAUTH_HEX);
});

test("approvalMessage matches the Hub for both sides", () => {
  const base = {
    pairingId: "pair-123",
    inviteId: "inv-456",
    ownerAFingerprint: "AAAA:BBBB",
    peerBFingerprint: "CCCC:DDDD",
    verificationNonceHashHex: TOKENHASH_HEX,
    expiresAtUnix: 1700000000,
  };
  assert.equal(hex(approvalMessage({ ...base, side: "OWNER_A" })), APPROVAL_A_HEX);
  assert.equal(hex(approvalMessage({ ...base, side: "OWNER_B" })), APPROVAL_B_HEX);
});

test("guardMessage matches the Hub (base64url-raw nonce)", () => {
  assert.equal(hex(guardMessage("pairing.approve", "pair-123", NONCE16, 1700000000)), GUARDMSG_HEX);
});

test("encodeGuardToken matches the Hub's base64url-raw(JSON)", () => {
  assert.equal(
    encodeGuardToken({ nonce: "AAECAwQFBgcICQoLDA0ODw", issuedAt: 1700000000, signature: "c2ln" }),
    GUARDTOKEN,
  );
});

test("canonical builders reject a newline-injecting field", () => {
  const approvalBase = {
    pairingId: "p",
    inviteId: "i",
    ownerAFingerprint: "A",
    peerBFingerprint: "B",
    verificationNonceHashHex: TOKENHASH_HEX,
    expiresAtUnix: 1700000000,
    side: "OWNER_A" as const,
  };
  assert.throws(() => popMessage("deadbeef\ninjected", Buffer.from(PUB_HEX, "hex")));
  assert.throws(() => approvalMessage({ ...approvalBase, pairingId: "p\n1" }));
  assert.throws(() => approvalMessage({ ...approvalBase, peerBFingerprint: "B\rX" }));
  assert.throws(() => peerAuthMessage("peer\nabc", NONCE32));
  assert.throws(() => guardMessage("pairing.approve", "res\nid", NONCE16, 1700000000));
});

test("approvalMessage rejects an out-of-range side and guardMessage an unknown action", () => {
  assert.throws(() =>
    approvalMessage({
      pairingId: "p",
      inviteId: "i",
      ownerAFingerprint: "A",
      peerBFingerprint: "B",
      verificationNonceHashHex: TOKENHASH_HEX,
      expiresAtUnix: 1700000000,
      side: "OWNER_C" as unknown as "OWNER_A",
    }),
  );
  assert.throws(() => guardMessage("not.an.action" as unknown as "peer.invite", "", NONCE16, 1700000000));
});

test("sign/verify round-trips every canonical message; tamper fails closed", () => {
  const { publicKey, privateKey } = generateEd25519();
  const messages = [
    popMessage(hashToken(TOKEN), publicKey),
    approvalMessage({
      pairingId: "p",
      inviteId: "i",
      ownerAFingerprint: "A",
      peerBFingerprint: "B",
      verificationNonceHashHex: TOKENHASH_HEX,
      expiresAtUnix: 1700000000,
      side: "OWNER_B",
    }),
    peerAuthMessage("peer-abc", NONCE32),
    guardMessage("peer.invite", "", NONCE16, 1700000000),
  ];
  for (const msg of messages) {
    const sig = sign(privateKey, msg);
    assert.equal(sig.length, 64);
    assert.equal(verify(publicKey, msg, sig), true);
    assert.equal(verify(importRawPublicKey(publicKey), msg, sig), true);
    const tampered = new Uint8Array(msg);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    assert.equal(verify(publicKey, tampered, sig), false);
  }
});

test("verify fails closed on malformed inputs rather than throwing", () => {
  const { publicKey } = generateEd25519();
  assert.equal(verify(publicKey, new Uint8Array([1, 2, 3]), new Uint8Array(10)), false);
  assert.equal(verify(new Uint8Array(5), new Uint8Array([1]), new Uint8Array(64)), false);
});

const PEER_ATTACHMENT_AUTH_HEX =
  "6f70656e636c61772d73757065726c696e6b3a706565722d6174746163686d656e742d617574683a76310a706565722d6162630a504f53540a2f76312f706565722d6174746163686d656e74730a0a303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030300a31373030303030303030";

// Go Hub peer-auth known-answer vector. The empty line is the query.
test("peerAttachmentAuthMessage matches the Hub byte-for-byte", () => {
  const bodySha256 = Buffer.from("00".repeat(32), "hex");
  const got = peerAttachmentAuthMessage("peer-abc", "POST", "/v1/peer-attachments", "", bodySha256, 1700000000);
  assert.equal(hex(got), PEER_ATTACHMENT_AUTH_HEX);
});

test("peerAttachmentAuthMessage rejects a newline-injecting peerId", () => {
  assert.throws(() =>
    peerAttachmentAuthMessage("peer\nabc", "POST", "/v1/peer-attachments", "", new Uint8Array(32), 1700000000),
  );
});

test("peerAttachmentAuthMessage binds the query so a rewritten runtime does not verify", () => {
  const body = new Uint8Array(32);
  const openclaw = peerAttachmentAuthMessage("peer-abc", "GET", "/v1/peer/skill-commands/pending", "runtime=openclaw", body, 1700000000);
  const hermes = peerAttachmentAuthMessage("peer-abc", "GET", "/v1/peer/skill-commands/pending", "runtime=hermes", body, 1700000000);
  assert.notEqual(hex(openclaw), hex(hermes));
  assert.throws(() =>
    peerAttachmentAuthMessage("peer-abc", "GET", "/v1/peer/skill-commands/pending", "runtime=openclaw\nruntime=hermes", body, 1700000000),
  );
});

test("savePrivateKey writes 0600 and loads back to the same key", () => {
  const dir = mkdtempSync(join(tmpdir(), "superlink-key-"));
  const path = join(dir, "id_ed25519.der");
  try {
    const { publicKey, privateKey } = generateEd25519();
    savePrivateKey(path, privateKey);
    // Windows does not expose POSIX mode bits reliably.
    if (process.platform !== "win32") {
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
    const loaded = loadPrivateKey(path);
    assert.equal(hex(exportRawPublicKey(loaded)), hex(publicKey));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
