import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileAttachStore, InMemoryAttachStore } from "./attach-store.js";
import type { AttachmentRef } from "../protocol/attachment.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "superlink-attach-store-"));
}

const REF_A: AttachmentRef = {
  mimeType: "text/plain",
  sizeBytes: 3,
  sha256: "a".repeat(64),
  data: Buffer.from("abc").toString("base64"),
};
const REF_B: AttachmentRef = { mimeType: "image/png", sizeBytes: 10, sha256: "b".repeat(64), id: "att_1" };

test("FileAttachStore round-trips an added ref and returns [] when absent", () => {
  const dir = tmp();
  try {
    const store = new FileAttachStore(dir);
    assert.deepEqual(store.list("conv-1", "turn-1"), []);
    store.add("conv-1", "turn-1", REF_A);
    assert.deepEqual(store.list("conv-1", "turn-1"), [REF_A]);
    const reopened = new FileAttachStore(dir);
    assert.deepEqual(reopened.list("conv-1", "turn-1"), [REF_A]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FileAttachStore accumulates multiple adds to the same (conversationId, turnId) in order", () => {
  const dir = tmp();
  try {
    const store = new FileAttachStore(dir);
    store.add("conv-1", "turn-1", REF_A);
    store.add("conv-1", "turn-1", REF_B);
    assert.deepEqual(store.list("conv-1", "turn-1"), [REF_A, REF_B]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FileAttachStore keeps distinct turnIds within one conversationId independent", () => {
  const dir = tmp();
  try {
    const store = new FileAttachStore(dir);
    store.add("conv-1", "turn-1", REF_A);
    store.add("conv-1", "turn-2", REF_B);
    assert.deepEqual(store.list("conv-1", "turn-1"), [REF_A]);
    assert.deepEqual(store.list("conv-1", "turn-2"), [REF_B]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FileAttachStore keeps distinct conversationIds independent", () => {
  const dir = tmp();
  try {
    const store = new FileAttachStore(dir);
    store.add("conv-1", "turn-1", REF_A);
    store.add("conv-2", "turn-1", REF_B);
    assert.deepEqual(store.list("conv-1", "turn-1"), [REF_A]);
    assert.deepEqual(store.list("conv-2", "turn-1"), [REF_B]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clear() removes only the targeted (conversationId, turnId), leaving siblings intact", () => {
  const dir = tmp();
  try {
    const store = new FileAttachStore(dir);
    store.add("conv-1", "turn-1", REF_A);
    store.add("conv-1", "turn-2", REF_B);
    store.add("conv-2", "turn-1", REF_B);
    store.clear("conv-1", "turn-1");
    assert.deepEqual(store.list("conv-1", "turn-1"), []);
    assert.deepEqual(store.list("conv-1", "turn-2"), [REF_B]);
    assert.deepEqual(store.list("conv-2", "turn-1"), [REF_B]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clear() on an absent key is a no-op (never throws)", () => {
  const dir = tmp();
  try {
    const store = new FileAttachStore(dir);
    assert.doesNotThrow(() => store.clear("nope", "nope"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FileAttachStore treats a malformed file as empty (fail-closed)", () => {
  const dir = tmp();
  try {
    const store = new FileAttachStore(dir);
    store.add("conv-1", "turn-1", REF_A);
    writeFileSync(store.path, "{ not json");
    assert.deepEqual(store.list("conv-1", "turn-1"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FileAttachStore writes restrictive file/dir modes", () => {
  const dir = tmp();
  try {
    const store = new FileAttachStore(dir);
    store.add("conv-1", "turn-1", REF_A);
    if (process.platform !== "win32") {
      assert.equal(statSync(store.path).mode & 0o777, 0o600);
      assert.equal(statSync(dir).mode & 0o777, 0o700);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("InMemoryAttachStore round-trips without touching the filesystem", () => {
  const store = new InMemoryAttachStore();
  assert.deepEqual(store.list("conv-1", "turn-1"), []);
  store.add("conv-1", "turn-1", REF_A);
  store.add("conv-1", "turn-1", REF_B);
  assert.deepEqual(store.list("conv-1", "turn-1"), [REF_A, REF_B]);
  store.clear("conv-1", "turn-1");
  assert.deepEqual(store.list("conv-1", "turn-1"), []);
});
