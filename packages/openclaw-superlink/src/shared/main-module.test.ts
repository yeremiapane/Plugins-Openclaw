import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainModule } from "./main-module.js";

test("a bin started through a symlink still counts as the main module", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sl-main-"));
  const target = join(dir, "cli.js");
  const link = join(dir, "superlink");
  writeFileSync(target, "");
  try {
    symlinkSync(target, link);
  } catch {
    t.skip("symlinks are not permitted here");
    return;
  }
  assert.equal(isMainModule(pathToFileURL(target).href, link), true);
  assert.equal(isMainModule(pathToFileURL(target).href, target), true);
});

test("another file, a missing argument or a bad URL is not the main module", () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-main-"));
  const a = join(dir, "a.js");
  const b = join(dir, "b.js");
  writeFileSync(a, "");
  writeFileSync(b, "");
  assert.equal(isMainModule(pathToFileURL(a).href, b), false);
  assert.equal(isMainModule(pathToFileURL(a).href, undefined), false);
  assert.equal(isMainModule("not a url", a), false);
});
