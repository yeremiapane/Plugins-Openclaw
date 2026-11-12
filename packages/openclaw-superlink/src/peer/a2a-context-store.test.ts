import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileA2aContextStore, InMemoryA2aContextStore } from "./a2a-context-store.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "superlink-a2a-ctx-"));
}

test("FileA2aContextStore round-trips a mapping and returns null when absent", () => {
  const dir = tmp();
  try {
    const store = new FileA2aContextStore(dir);
    assert.equal(store.get("conv-1"), null);
    store.set("conv-1", "ctx-abc");
    assert.equal(store.get("conv-1"), "ctx-abc");
    const reopened = new FileA2aContextStore(dir);
    assert.equal(reopened.get("conv-1"), "ctx-abc");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FileA2aContextStore keeps multiple conversations independent and supports overwrite", () => {
  const dir = tmp();
  try {
    const store = new FileA2aContextStore(dir);
    store.set("conv-1", "ctx-a");
    store.set("conv-2", "ctx-b");
    assert.equal(store.get("conv-1"), "ctx-a");
    assert.equal(store.get("conv-2"), "ctx-b");
    store.set("conv-1", "ctx-a2");
    assert.equal(store.get("conv-1"), "ctx-a2");
    assert.equal(store.get("conv-2"), "ctx-b");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FileA2aContextStore treats a malformed file as empty (fail-closed)", () => {
  const dir = tmp();
  try {
    const store = new FileA2aContextStore(dir);
    store.set("conv-1", "ctx-a");
    writeFileSync(store.path, "{ not json");
    assert.equal(store.get("conv-1"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FileA2aContextStore writes restrictive file/dir modes", () => {
  const dir = tmp();
  try {
    const store = new FileA2aContextStore(dir);
    store.set("conv-1", "ctx-a");
    if (process.platform !== "win32") {
      assert.equal(statSync(store.path).mode & 0o777, 0o600);
      assert.equal(statSync(dir).mode & 0o777, 0o700);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("InMemoryA2aContextStore round-trips without touching the filesystem", () => {
  const store = new InMemoryA2aContextStore();
  assert.equal(store.get("conv-1"), null);
  store.set("conv-1", "ctx-a");
  assert.equal(store.get("conv-1"), "ctx-a");
});
