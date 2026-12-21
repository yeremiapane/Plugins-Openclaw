import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secretKeyInfo } from "./secrets.js";

test("secret key creation refuses a symlink and leaves the target mode alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-key-"));
  try {
    const target = join(dir, "target");
    writeFileSync(target, "keep-me");
    const before = lstatSync(target).mode;
    try {
      symlinkSync(target, join(dir, ".superlink-secret-key.pem"));
    } catch {
      return;
    }
    const cfg = join(dir, "config.json");
    writeFileSync(cfg, "{}");
    const res = await secretKeyInfo(cfg);
    assert.equal(res.ok, false);
    assert.equal(lstatSync(target).mode, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("secret key creation writes a private key when the path is absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-key-"));
  try {
    const cfg = join(dir, "config.json");
    writeFileSync(cfg, "{}");
    const res = await secretKeyInfo(cfg);
    assert.equal(res.ok, true);
    const st = lstatSync(join(dir, ".superlink-secret-key.pem"));
    assert.equal(st.isSymbolicLink(), false);
    assert.equal(st.isFile(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
