import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SetupError, renderEnv, serviceDefinition, validateOptions, writeSecretFile } from "./setup.js";

const base = { dir: "d", binDir: "b", databaseUrl: "postgres://u:p@127.0.0.1/db", password: "long-enough-password" };

test("validateOptions rejects weak or malformed input", () => {
  if (typeof process.getuid === "function" && process.getuid() === 0) return;
  validateOptions(base);
  assert.throws(() => validateOptions({ ...base, password: "short" }), SetupError);
  assert.throws(() => validateOptions({ ...base, databaseUrl: "mysql://x" }), SetupError);
  assert.throws(() => validateOptions({ ...base, hubPublicUrl: "http://example.com" }), SetupError);
});

test("renderEnv refuses control characters (no variable injection)", () => {
  assert.throws(() => renderEnv({ A: "x\nB=evil" }), SetupError);
  assert.equal(renderEnv({ A: "1", B: "2" }), "A=1\nB=2\n");
});

test("writeSecretFile never overwrites and is owner-only on POSIX", () => {
  const p = join(mkdtempSync(join(tmpdir(), "sl-")), "s");
  writeSecretFile(p, "one");
  assert.throws(() => writeSecretFile(p, "two"));
  assert.equal(readFileSync(p, "utf8"), "one");
  if (process.platform !== "win32") assert.equal(statSync(p).mode & 0o777, 0o600);
  writeFileSync(p, "x");
});

test("service definitions keep secrets out of the unit and bind the env file", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    for (const name of ["hub", "dashboard"] as const) {
      const d = serviceDefinition(platform, "/home/u", "/opt/sl", name);
      const all = d.files.map((f) => f.content).join("\n");
      assert.match(all, name === "hub" ? /hub\.env/ : /dashboard\.env/);
      assert.doesNotMatch(all, /DATABASE_URL|DASH_HUB_TOKEN|PASSWORD/);
      assert.ok(d.files.length >= 1);
    }
  }
});
