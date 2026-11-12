// Shared Go/TS vector prevents message-kind ACL drift.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  allowedFromHub,
  allowedFromOwner,
  allowedFromPeer,
  explicitlyRejectedFromPeer,
  isConversationBound,
  isKnownKind,
  type MessageKind,
} from "./kinds.js";
import { validateEnvelope } from "./envelope.js";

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

interface KindsACLVectors {
  knownKinds: string[];
  unknownKinds: string[];
  ownerAllowed: string[];
  peerAllowed: string[];
  hubAllowed: string[];
  rejectedFromPeer: string[];
  conversationBound: Record<string, boolean>;
  structuralCases: Array<{ name: string; envelope: unknown; valid: boolean }>;
}

const vectors: KindsACLVectors = JSON.parse(readFileSync(join(VECTORS_DIR, "kinds-acl.json"), "utf8"));

test("contract: known/unknown kinds match the Go vector", () => {
  for (const k of vectors.knownKinds) assert.equal(isKnownKind(k), true, k);
  for (const k of vectors.unknownKinds) assert.equal(isKnownKind(k), false, k);
});

test("contract: directional ACL predicates match the Go vector for every known kind", () => {
  for (const k of vectors.knownKinds) {
    const kind = k as MessageKind;
    assert.equal(allowedFromOwner(kind), vectors.ownerAllowed.includes(k), `allowedFromOwner(${k})`);
    assert.equal(allowedFromPeer(kind), vectors.peerAllowed.includes(k), `allowedFromPeer(${k})`);
    assert.equal(allowedFromHub(kind), vectors.hubAllowed.includes(k), `allowedFromHub(${k})`);
    assert.equal(
      explicitlyRejectedFromPeer(kind),
      vectors.rejectedFromPeer.includes(k),
      `explicitlyRejectedFromPeer(${k})`,
    );
    assert.equal(isConversationBound(kind), vectors.conversationBound[k], `isConversationBound(${k})`);
  }
});

test("contract: structural validation cases match the Go vector", () => {
  assert.ok(vectors.structuralCases.length > 0, "expected at least one structural case");
  for (const c of vectors.structuralCases) {
    const r = validateEnvelope(c.envelope);
    assert.equal(r.ok, c.valid, c.name);
  }
});
