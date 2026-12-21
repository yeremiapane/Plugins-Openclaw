import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceRegularFile, tightenDirectory, tightenFile } from "./dirlock.js";

test("tightenDirectory refuses a symlink and leaves its target mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-arch-"));
  try {
    const target = join(dir, "real");
    writeFileSync(target, "x");
    const before = lstatSync(target).mode;
    const link = join(dir, "archive");
    try {
      symlinkSync(target, link);
    } catch {
      return;
    }
    await assert.rejects(() => tightenDirectory(link), /not a directory/);
    assert.equal(lstatSync(target).mode, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tightenFile refuses a symlink", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-arch-"));
  try {
    const target = join(dir, "real");
    writeFileSync(target, "x");
    const link = join(dir, "backup.tgz");
    try {
      symlinkSync(target, link);
    } catch {
      return;
    }
    assert.equal(await tightenFile(link), false);
    await replaceRegularFile(link, "replaced");
    assert.equal(readFileSync(target, "utf8"), "x");
    assert.equal(lstatSync(link).isSymbolicLink(), false);
    assert.equal(readFileSync(link, "utf8"), "replaced");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
