// Byte-exact Hub signing formats: domain-separated UTF-8 with lowercase hex.

import { createHash } from "node:crypto";
import { base32EncodeNoPad } from "./base32.js";

const enc = new TextEncoder();

const TAG_POP = "openclaw-superlink:pop:v1";
const TAG_APPROVAL = "openclaw-superlink:approval:v1";
const TAG_PEER_AUTH = "openclaw-superlink:peer-auth:v1";
// REST attachment auth is distinct from the WSS peer challenge.
const TAG_PEER_ATTACHMENT_AUTH = "openclaw-superlink:peer-attachment-auth:v1";
const TAG_LIVE_GUARD = "openclaw-superlink:live-guard:v1";
const TAG_SAS = "openclaw-superlink:sas:v1";

export type ActorSide = "OWNER_A" | "OWNER_B";

// Must match the Hub's live-guard action allowlist.
export type GuardAction =
  | "peer.invite"
  | "pairing.approve"
  | "pairing.reject"
  | "peer.revoke"
  | "conversation.initiate"
  | "conversation.ask"
  | "clarification.answer"
  | "attachment.upload"
  | "peer.describe"
  | "skill.exec"
  | "agents.report";
const GUARD_ACTIONS = new Set<string>([
  "peer.invite",
  "pairing.approve",
  "pairing.reject",
  "peer.revoke",
  "conversation.initiate",
  "conversation.ask",
  "clarification.answer",
  "attachment.upload",
  "peer.describe",
  "skill.exec",
  "agents.report",
]);

// Reject delimiter injection without echoing input.
function assertNoNewline(value: string): void {
  if (value.includes("\n") || value.includes("\r")) {
    throw new Error("signed-message field contains a forbidden newline");
  }
}

function sha256(...parts: Uint8Array[]): Uint8Array {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}

function lowerHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** tokenHash = SHA-256 of the UTF-8 bytes of the raw (base64url) token STRING. */
export function hashToken(rawToken: string): Uint8Array {
  return sha256(enc.encode(rawToken));
}

/** Proof-of-possession over the token hash and peer public key. */
export function popMessage(tokenHash: Uint8Array | string, peerPublicKey: Uint8Array): Uint8Array {
  const thHex = typeof tokenHash === "string" ? tokenHash.toLowerCase() : lowerHex(tokenHash);
  assertNoNewline(thHex);
  return enc.encode(`${TAG_POP}\n${thHex}\n${lowerHex(peerPublicKey)}`);
}

export interface ApprovalFields {
  pairingId: string;
  inviteId: string;
  ownerAFingerprint: string;
  peerBFingerprint: string;
  verificationNonceHashHex: string;
  expiresAtUnix: number;
  side: ActorSide;
}

/** Bind approval to both identities, nonce commitment, expiry, and side. */
export function approvalMessage(f: ApprovalFields): Uint8Array {
  if (f.side !== "OWNER_A" && f.side !== "OWNER_B") {
    throw new Error("approvalMessage: invalid side");
  }
  const parts = [
    TAG_APPROVAL,
    f.pairingId,
    f.inviteId,
    f.ownerAFingerprint,
    f.peerBFingerprint,
    f.verificationNonceHashHex.toLowerCase(),
    String(f.expiresAtUnix),
    f.side,
  ];
  for (const p of parts) assertNoNewline(p);
  return enc.encode(parts.join("\n"));
}

/** Peer's response to a WSS connection challenge: binds peerId and the nonce. */
export function peerAuthMessage(peerId: string, nonce: Uint8Array): Uint8Array {
  assertNoNewline(peerId);
  return enc.encode(`${TAG_PEER_AUTH}\n${peerId}\n${lowerHex(nonce)}`);
}

/** Bind peer REST auth to method, path, raw query, body hash, and Unix timestamp. rawQuery has no leading "?". */
export function peerAttachmentAuthMessage(
  peerId: string,
  method: string,
  path: string,
  rawQuery: string,
  bodySha256: Uint8Array,
  timestampUnixSeconds: number,
): Uint8Array {
  assertNoNewline(peerId);
  assertNoNewline(method);
  assertNoNewline(path);
  assertNoNewline(rawQuery);
  return enc.encode(
    `${TAG_PEER_ATTACHMENT_AUTH}\n${peerId}\n${method}\n${path}\n${rawQuery}\n${lowerHex(bodySha256)}\n${String(timestampUnixSeconds)}`,
  );
}

/** Owner intent proof with an unpadded base64url nonce. */
export function guardMessage(
  action: GuardAction,
  resourceId: string,
  nonce: Uint8Array,
  issuedAtUnix: number,
): Uint8Array {
  if (!GUARD_ACTIONS.has(action)) throw new Error("guardMessage: invalid action");
  assertNoNewline(resourceId);
  const nonceB64Url = Buffer.from(nonce).toString("base64url");
  return enc.encode(`${TAG_LIVE_GUARD}\n${action}\n${resourceId}\n${nonceB64Url}\n${String(issuedAtUnix)}`);
}

export interface GuardProof {
  nonce: string;
  issuedAt: number;
  signature: string;
}

/** Encode the Go-compatible base64url JSON guard token. */
export function encodeGuardToken(proof: GuardProof): string {
  const json = JSON.stringify({
    nonce: proof.nonce,
    issuedAt: proof.issuedAt,
    signature: proof.signature,
  });
  return Buffer.from(json, "utf8").toString("base64url");
}

/** SHA-256 public-key fingerprint as grouped uppercase hex. */
export function fingerprint(publicKey: Uint8Array): string {
  const hex = lowerHex(sha256(publicKey)).toUpperCase();
  return groupEvery(hex, 4, ":");
}

/** Derive a key-order-independent short authentication string. */
export function deriveSAS(pubA: Uint8Array, pubB: Uint8Array, nonce: Uint8Array): string {
  const [first, second] = compareBytes(pubA, pubB) <= 0 ? [pubA, pubB] : [pubB, pubA];
  const digest = sha256(enc.encode(TAG_SAS), first, second, nonce).slice(0, 10);
  return groupEvery(base32EncodeNoPad(digest), 4, "-");
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

function groupEvery(s: string, size: number, sep: string): string {
  const groups: string[] = [];
  for (let i = 0; i < s.length; i += size) groups.push(s.slice(i, i + size));
  return groups.join(sep);
}
