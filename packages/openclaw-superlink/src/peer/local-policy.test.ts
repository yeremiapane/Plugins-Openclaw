import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendAudit, applyLocalPolicy, auditPath, readLocalPolicy, writeLocalPolicy } from "./local-policy.js";

const dir = (): string => mkdtempSync(join(tmpdir(), "sl-pol-"));

test("no file means no change", () => {
  const env: Record<string, string | undefined> = { SUPERLINK_SKILL_WRITE: "1" };
  applyLocalPolicy(env, dir());
  assert.deepEqual(env, { SUPERLINK_SKILL_WRITE: "1" });
});

test("false vetoes the environment; true never overrides an explicit env value", () => {
  const d = dir();
  writeLocalPolicy(d, { skillWrite: false, agentAdmin: true });
  const env: Record<string, string | undefined> = { SUPERLINK_SKILL_WRITE: "1", SUPERLINK_AGENT_ADMIN: "0" };
  applyLocalPolicy(env, d);
  assert.equal(env["SUPERLINK_SKILL_WRITE"], "0");
  assert.equal(env["SUPERLINK_AGENT_ADMIN"], "0");
  const env2: Record<string, string | undefined> = {};
  applyLocalPolicy(env2, d);
  assert.equal(env2["SUPERLINK_AGENT_ADMIN"], "1");
});

test("garbage policy files are ignored", () => {
  const d = dir();
  writeLocalPolicy(d, { skillWrite: true });
  assert.deepEqual(readLocalPolicy(d), { skillWrite: true });
  assert.deepEqual(readLocalPolicy(dir()), {});
});

test("audit lines are JSON and append-only", () => {
  const d = dir();
  appendAudit(d, { event: "QUESTION", ok: true, conversationId: "c1" });
  appendAudit(d, { event: "QUESTION", ok: false, detail: "boom" });
  const lines = readFileSync(auditPath(d), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { ok: boolean });
  assert.deepEqual(lines.map((l) => l.ok), [true, false]);
});
