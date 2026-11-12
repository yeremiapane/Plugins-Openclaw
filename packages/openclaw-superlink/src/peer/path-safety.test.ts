import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PathSafetyError, resolveWithinAnyWorkspace, resolveWithinWorkspace } from "./path-safety.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "superlink-path-safety-"));
}

test("resolves a simple nested relative path under the root", () => {
  const root = tmp();
  try {
    assert.equal(resolveWithinWorkspace(root, "notes.txt"), join(root, "notes.txt"));
    assert.equal(
      resolveWithinWorkspace(root, join("sub", "dir", "a.txt")),
      join(root, "sub", "dir", "a.txt"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("'.' resolves to the root itself (not an escape)", () => {
  const root = tmp();
  try {
    assert.equal(resolveWithinWorkspace(root, "."), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects '..' traversal that would escape the root", () => {
  const root = tmp();
  try {
    assert.throws(() => resolveWithinWorkspace(root, ".."), PathSafetyError);
    assert.throws(() => resolveWithinWorkspace(root, join("..", "etc", "passwd")), PathSafetyError);
    assert.throws(() => resolveWithinWorkspace(root, join("a", "..", "..", "b")), PathSafetyError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects an absolute path outside the root", () => {
  const root = tmp();
  try {
    const outside = join(tmpdir(), `definitely-not-${Date.now()}`);
    assert.throws(() => resolveWithinWorkspace(root, outside), PathSafetyError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an absolute path that happens to equal the root itself is accepted", () => {
  const root = tmp();
  try {
    assert.equal(resolveWithinWorkspace(root, root), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a NUL byte in the path", () => {
  const root = tmp();
  try {
    assert.throws(() => resolveWithinWorkspace(root, "evil\u0000.txt"), PathSafetyError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects empty/missing inputs", () => {
  assert.throws(() => resolveWithinWorkspace("", "a.txt"), PathSafetyError);
  assert.throws(() => resolveWithinWorkspace("/root", ""), PathSafetyError);
});

test("a sibling directory sharing the root as a string prefix is still rejected (the check requires the separator)", () => {
  const root = tmp();
  try {
    // A sibling sharing the root prefix must remain outside the root.
    const sibling = `${root}-sibling`;
    assert.throws(() => resolveWithinWorkspace(root, sibling), PathSafetyError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveWithinAnyWorkspace accepts a path confined to any configured root", () => {
  const rootA = tmp();
  const rootB = tmp();
  try {
    assert.equal(resolveWithinAnyWorkspace([rootA, rootB], "notes.txt"), join(rootA, "notes.txt"));
    const absoluteInB = join(rootB, "img.png");
    assert.equal(resolveWithinAnyWorkspace([rootA, rootB], absoluteInB), absoluteInB);
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test("resolveWithinAnyWorkspace rejects a path confined to none of the configured roots", () => {
  const rootA = tmp();
  const rootB = tmp();
  try {
    const outside = join(tmpdir(), `definitely-not-${Date.now()}`);
    assert.throws(() => resolveWithinAnyWorkspace([rootA, rootB], outside), PathSafetyError);
    assert.throws(() => resolveWithinAnyWorkspace([rootA, rootB], join("..", "etc", "passwd")), PathSafetyError);
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test("resolveWithinAnyWorkspace rejects an empty roots list", () => {
  assert.throws(() => resolveWithinAnyWorkspace([], "a.txt"), PathSafetyError);
});
