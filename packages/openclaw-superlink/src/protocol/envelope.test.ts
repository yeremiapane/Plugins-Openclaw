import { test } from "node:test";
import assert from "node:assert/strict";
import { validateEnvelope } from "./envelope.js";
import {
  allowedFromHub,
  allowedFromOwner,
  allowedFromPeer,
  explicitlyRejectedFromPeer,
  isConversationBound,
  isKnownKind,
} from "./kinds.js";

const base = {
  version: 1,
  messageId: "m-1",
  type: "ANSWER",
  conversationId: "c-1",
  timestamp: "2026-10-21T08:00:00Z",
};

test("accepts a valid conversation-bound frame", () => {
  const r = validateEnvelope(base);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.value.type, "ANSWER");
    assert.equal(r.value.conversationId, "c-1");
  }
});

test("accepts ACK/HEARTBEAT without a conversationId", () => {
  for (const type of ["ACK", "HEARTBEAT"]) {
    const r = validateEnvelope({ version: 1, messageId: "m", type, timestamp: "2026-10-21T08:00:00Z" });
    assert.equal(r.ok, true, `${type} should be accepted`);
  }
});

test("rejects version != 1", () => {
  const r = validateEnvelope({ ...base, version: 2 });
  assert.equal(r.ok, false);
});

test("rejects missing required fields", () => {
  for (const key of ["messageId", "type", "timestamp"]) {
    const bad: Record<string, unknown> = { ...base };
    delete bad[key];
    const r = validateEnvelope(bad);
    assert.equal(r.ok, false, `missing ${key} must fail`);
  }
});

test("rejects oversized ids and type", () => {
  assert.equal(validateEnvelope({ ...base, messageId: "x".repeat(129) }).ok, false);
  assert.equal(validateEnvelope({ ...base, conversationId: "x".repeat(129) }).ok, false);
  assert.equal(validateEnvelope({ ...base, type: "x".repeat(65) }).ok, false);
});

test("rejects unknown kinds", () => {
  assert.equal(validateEnvelope({ ...base, type: "WHATEVER" }).ok, false);
});

test("rejects a conversation-bound kind without conversationId", () => {
  const r = validateEnvelope({ version: 1, messageId: "m", type: "ANSWER", timestamp: "2026-10-21T08:00:00Z" });
  assert.equal(r.ok, false);
});

test("rejects non-object / array payload", () => {
  assert.equal(validateEnvelope({ ...base, payload: [1, 2] }).ok, false);
  assert.equal(validateEnvelope({ ...base, payload: "x" }).ok, false);
});

test("accepts an object payload and an absent payload", () => {
  assert.equal(validateEnvelope({ ...base, payload: { a: 1 } }).ok, true);
  assert.equal(validateEnvelope({ ...base, payload: null }).ok, true);
});

test("rejects a non-object input", () => {
  assert.equal(validateEnvelope(null).ok, false);
  assert.equal(validateEnvelope("x").ok, false);
  assert.equal(validateEnvelope([base]).ok, false);
});

test("ACL predicates mirror kinds.go", () => {
  assert.equal(allowedFromOwner("QUESTION"), true);
  assert.equal(allowedFromOwner("ANSWER"), false);
  assert.equal(allowedFromPeer("ANSWER"), true);
  assert.equal(allowedFromPeer("QUESTION"), false);
  assert.equal(allowedFromHub("DELIVERY_STATUS"), true);
  assert.equal(allowedFromHub("ANSWER"), false);
  assert.equal(explicitlyRejectedFromPeer("QUESTION"), true);
  assert.equal(explicitlyRejectedFromPeer("TOOL_EXECUTE"), true);
  assert.equal(explicitlyRejectedFromPeer("ANSWER"), false);
  assert.equal(isConversationBound("ACK"), false);
  assert.equal(isConversationBound("QUESTION"), true);
  assert.equal(isKnownKind("QUESTION"), true);
  assert.equal(isKnownKind("NOPE"), false);
});
