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
    writeFileSync(join(dir, "hermes"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "hermes"), 0o755);
    writeFileSync(join(dir, "openclaw"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "openclaw"), 0o644);
    assert.equal(commandOnPath("hermes", { PATH: dir }), true);
    assert.equal(commandOnPath("openclaw", { PATH: dir }), false);
    assert.equal(commandOnPath("hermes", { PATH: "/no/such/bin" }), false);
    assert.equal(commandOnPath("hermes", { PATH: "" }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
