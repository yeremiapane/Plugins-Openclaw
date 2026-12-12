import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extAct, extGet } from "./extensions.js";
import { lastQr } from "./secrets.js";

test("grant adds and removes a plugin on the chosen agents only, keeps the rest, refuses unknown agents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ext-"));
  const f = join(dir, "openclaw.json");
  const doc = { agents: { entries: { a: { tools: { alsoAllow: ["x"] } }, b: {}, c: { model: "m" } } }, other: 1 };
  await writeFile(f, JSON.stringify(doc));
  const act = async (o: object) => extAct("openclaw", f, JSON.stringify(o));
  assert.equal((await act({ action: "grant", kind: "plugin", name: "tavily", targets: "a,b" })).ok, true);
  let d = JSON.parse(await readFile(f, "utf8"));
  assert.deepEqual(d.agents.entries.a.tools.alsoAllow, ["x", "tavily"]);
  assert.deepEqual(d.agents.entries.b.tools.alsoAllow, ["tavily"]);
  assert.equal(d.agents.entries.c.tools, undefined);
  assert.equal(d.other, 1);
  assert.equal((await act({ action: "grant", kind: "plugin", name: "tavily", targets: "*" })).ok, true);
  d = JSON.parse(await readFile(f, "utf8"));
  assert.deepEqual(d.agents.entries.c.tools.alsoAllow, ["tavily"]);
  assert.equal((await act({ action: "revoke", kind: "plugin", name: "tavily", targets: "b" })).ok, true);
  d = JSON.parse(await readFile(f, "utf8"));
  assert.deepEqual(d.agents.entries.b.tools.alsoAllow, []);
  assert.deepEqual(d.agents.entries.a.tools.alsoAllow, ["x", "tavily"]);
  assert.equal((await act({ action: "grant", kind: "plugin", name: "tavily", targets: "nope" })).ok, false);
  assert.equal((await act({ action: "grant", kind: "plugin", name: "tavily" })).ok, false);
  assert.equal((await extAct("hermes", f, JSON.stringify({ action: "grant", kind: "plugin", name: "t", targets: "a" }))).ok, false);
  assert.equal((await act({ action: "enable", kind: "plugin", name: "t", targets: "a" })).ok, false);
});

test("lastQr returns the latest block picture only", () => {
  const q = (c: string): string => Array.from({ length: 12 }, () => c.repeat(20)).join("\n");
  assert.equal(lastQr("scan this\n" + q("█") + "\nwaiting\n" + q("▀") + "\n"), q("▀"));
  assert.equal(lastQr("no picture here"), undefined);
});

test("requests are validated before any command runs", async () => {
  const f = join(await mkdtemp(join(tmpdir(), "ext-")), "config.yaml");
  assert.equal((await extGet("hermes", f, "nope")).ok, false);
  assert.equal((await extGet("hermes", f, JSON.stringify({ action: "info", kind: "plugin", name: "../x" }))).ok, false);
  assert.equal((await extGet("hermes", f, JSON.stringify({ action: "search", query: "-x" }))).ok, false);
  const bad = async (o: object): Promise<boolean> => (await extAct("hermes", f, JSON.stringify(o))).ok;
  assert.equal(await bad({ action: "install", kind: "plugin", source: "--force" }), false);
  assert.equal(await bad({ action: "install", kind: "plugin", source: "a b" }), false);
  assert.equal(await bad({ action: "install", kind: "plugin", source: "x;rm" }), false);
  assert.equal(await bad({ action: "remove", kind: "plugin", name: "a/../b" }), false);
  assert.equal(await bad({ action: "install", kind: "mcp", name: "m", url: "file:///etc/passwd" }), false);
  assert.equal(await bad({ action: "install", kind: "mcp", name: "m", url: "https://x.example/mcp", command: "npx" }), false);
  assert.equal(await bad({ action: "install", kind: "channel", name: "whatsapp" }), false);
  assert.equal(await bad({ action: "setenv", kind: "plugin", name: "p", envName: "PATH", sealed: "x" }), false);
  assert.equal(await bad({ action: "login", kind: "plugin", name: "p" }), false);
  assert.equal((await extGet("hermes", undefined, "{}")).ok, false);
});
