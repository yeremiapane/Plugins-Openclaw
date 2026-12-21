import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandOnPath, runtimeProgram } from "./bin.js";

test("runtimeProgram names the runtime CLI", () => {
  assert.equal(runtimeProgram("hermes"), "hermes");
  assert.equal(runtimeProgram("openclaw"), "openclaw");
  assert.equal(runtimeProgram("other"), undefined);
});

test("commandOnPath finds an executable file and ignores a missing or non-executable one", () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-bin-"));
  try {
    // Windows finds programs through PATHEXT and has no exec bit, so there a program is "hermes.cmd" and
    // the "present but not executable" case cannot exist.
    const win = process.platform === "win32";
    writeFileSync(join(dir, win ? "hermes.cmd" : "hermes"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, win ? "hermes.cmd" : "hermes"), 0o755);
    if (!win) {
      writeFileSync(join(dir, "openclaw"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(dir, "openclaw"), 0o644);
    }
    assert.equal(commandOnPath("hermes", { PATH: dir }), true);
    assert.equal(commandOnPath("openclaw", { PATH: dir }), false);
    assert.equal(commandOnPath("hermes", { PATH: "/no/such/bin" }), false);
    assert.equal(commandOnPath("hermes", { PATH: "" }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
