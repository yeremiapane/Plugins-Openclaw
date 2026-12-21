import { test } from "node:test";
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { fastStartEnv, resetFastStartCheck } from "./cliEnv.js";
import { run } from "./secrets.js";

test("a CLI gets a bytecode and compile cache, and the image's ban on writing bytecode is lifted", () => {
  resetFastStartCheck();
  const env = fastStartEnv({ PATH: "x", PYTHONDONTWRITEBYTECODE: "1" });
  assert.ok(env.PYTHONPYCACHEPREFIX, "python cache folder");
  assert.ok(env.NODE_COMPILE_CACHE, "node compile cache folder");
  assert.equal(env.PYTHONDONTWRITEBYTECODE, undefined);
  assert.equal(env.PATH, "x");
});

test("the caller's environment object is left alone", () => {
  resetFastStartCheck();
  const base = { PYTHONDONTWRITEBYTECODE: "1" } as NodeJS.ProcessEnv;
  fastStartEnv(base);
  assert.equal(base.PYTHONDONTWRITEBYTECODE, "1");
  assert.equal(base.PYTHONPYCACHEPREFIX, undefined);
});

test("a cache folder the user already chose is kept", () => {
  resetFastStartCheck();
  const env = fastStartEnv({ PYTHONPYCACHEPREFIX: "/mine", NODE_COMPILE_CACHE: "/mine2", PYTHONDONTWRITEBYTECODE: "1" });
  assert.equal(env.PYTHONPYCACHEPREFIX, "/mine");
  assert.equal(env.NODE_COMPILE_CACHE, "/mine2");
  assert.equal(env.PYTHONDONTWRITEBYTECODE, "1", "nothing is lifted when the user chose the folder");
});

test("the cache folder is private to its owner", async (t) => {
  if (process.platform === "win32") return t.skip("no unix permissions");
  resetFastStartCheck();
  const env = fastStartEnv({});
  const dir = env.PYTHONPYCACHEPREFIX!.replace(/[/\\]py$/, "");
  const st = await stat(dir);
  assert.equal(st.mode & 0o077, 0);
  assert.equal(st.uid, process.getuid?.());
});

test("a CLI started through run() sees the cache settings", async () => {
  resetFastStartCheck();
  const r = await run(process.execPath, ["-e", "console.log(process.env.PYTHONPYCACHEPREFIX ? 'py' : 'no', process.env.NODE_COMPILE_CACHE ? 'node' : 'no')"], { timeoutMs: 20_000 });
  assert.equal(r.code, 0);
  assert.match(r.out, /py node/);
});
