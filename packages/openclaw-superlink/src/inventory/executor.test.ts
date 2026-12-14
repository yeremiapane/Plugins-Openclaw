import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySkillCommand, runSkillCommands, watchSkillWake, writeOverride } from "./executor.js";
import type { SkillCommand } from "../hub-client/types.js";

const body = (n: string): string => `---\nname: ${n}\ndescription: d\n---\nBody`;
const put = (skill: string, content = body(skill)): SkillCommand => ({ id: "c", agentId: "a", runtime: "claude", op: "put", skill, content });
const del = (skill: string): SkillCommand => ({ id: "c", agentId: "a", runtime: "claude", op: "delete", skill });

async function sandbox(): Promise<{ root: string; base: string }> {
  const base = await mkdtemp(join(tmpdir(), "sl-skill-"));
  const root = join(base, "skills");
  await mkdir(root);
  return { root, base };
}

test("put creates then updates a skill, leaving no temp files", async () => {
  const { root, base } = await sandbox();
  try {
    assert.deepEqual(await applySkillCommand(put("notes"), root), { ok: true, message: "created" });
    assert.equal(await readFile(join(root, "notes", "SKILL.md"), "utf8"), body("notes"));
    const v2 = `---\nname: notes\ndescription: v2\n---\n`;
    assert.deepEqual(await applySkillCommand(put("notes", v2), root), { ok: true, message: "updated" });
    assert.equal(await readFile(join(root, "notes", "SKILL.md"), "utf8"), v2);
    assert.deepEqual(await readdir(join(root, "notes")), ["SKILL.md"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("names that are paths, and bad content, are refused", async () => {
  const { root, base } = await sandbox();
  try {
    for (const n of ["../evil", "a/b", "..", ".", "Upper", "", "a\\b", "x".repeat(65)]) {
      assert.equal((await applySkillCommand(put(n, body("x")), root)).ok, false, n);
      assert.equal((await applySkillCommand(del(n), root)).ok, false, n);
    }
    assert.equal((await applySkillCommand(put("notes", "no front matter"), root)).ok, false);
    assert.equal((await applySkillCommand(put("notes", body("other")), root)).ok, false);
    assert.equal((await applySkillCommand(put("notes", body("notes") + "x".repeat(20000)), root)).ok, false);
    assert.equal((await applySkillCommand(put("notes", body("notes") + "\u0000"), root)).ok, false);
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(await readdir(base), ["skills"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a symlinked skill is never written through; delete removes only the link", async () => {
  const { root, base } = await sandbox();
  try {
    const shared = join(base, "shared-notes");
    await mkdir(shared);
    await writeFile(join(shared, "SKILL.md"), body("notes"));
    await symlink(shared, join(root, "notes"), "junction");
    const r = await applySkillCommand(put("notes", body("notes") + "changed"), root);
    assert.equal(r.ok, false);
    assert.equal(await readFile(join(shared, "SKILL.md"), "utf8"), body("notes"));
    assert.equal((await applySkillCommand(del("notes"), root)).ok, true);
    assert.equal(existsSync(join(root, "notes")), false);
    assert.equal(existsSync(join(shared, "SKILL.md")), true, "shared target must survive");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("delete only removes skill directories and finds one category down", async () => {
  const { root, base } = await sandbox();
  try {
    await mkdir(join(root, "apple", "notes"), { recursive: true });
    await writeFile(join(root, "apple", "notes", "SKILL.md"), body("notes"));
    await mkdir(join(root, "plain"));
    await writeFile(join(root, "plain", "other.txt"), "x");
    assert.equal((await applySkillCommand(del("plain"), root)).ok, false);
    assert.equal(existsSync(join(root, "plain", "other.txt")), true);
    assert.equal((await applySkillCommand(del("notes"), root)).ok, true);
    assert.equal(existsSync(join(root, "apple", "notes")), false);
    assert.equal((await applySkillCommand(del("notes"), root)).ok, false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a missing parent directory is not created", async () => {
  const { base } = await sandbox();
  try {
    assert.equal((await applySkillCommand(put("notes"), join(base, "nope", "skills"))).ok, false);
    assert.equal(existsSync(join(base, "nope")), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("runSkillCommands refuses a command aimed at another runtime", async () => {
  const results: Array<[string, boolean, string]> = [];
  const cmds = [
    { id: "x", agentId: "a", runtime: "hermes" as const, op: "put" as const, skill: "notes", content: body("notes") },
    { id: "y", agentId: "a", op: "get" as const, skill: "notes" } as SkillCommand,
  ];
  const n = await runSkillCommands(
    { claim: async () => cmds, finish: async (id, ok, message) => void results.push([id, ok, message]) },
    [{ runtime: "claude", readOnly: false, rootFor: () => undefined }],
  );
  assert.equal(n, 2);
  assert.deepEqual(results, [
    ["x", false, "command is for a different runtime"],
    ["y", false, "agent is not managed on this machine"],
  ]);
});

test("runSkillCommands reports unmanaged agents and per-command results", async () => {
  const { root, base } = await sandbox();
  try {
    const results: Array<[string, boolean]> = [];
    const cmds: SkillCommand[] = [
      { ...put("notes"), id: "1", agentId: "claude-code" },
      { ...put("notes"), id: "2", agentId: "stranger" },
    ];
    const n = await runSkillCommands(
      { claim: async (rt) => (rt === "claude" ? cmds : []), finish: async (id, ok) => void results.push([id, ok]) },
      [{ runtime: "claude", readOnly: false, rootFor: (id) => (id === "claude-code" ? root : undefined) }],
    );
    assert.equal(n, 2);
    assert.deepEqual(results, [["1", true], ["2", false]]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("get reads a skill, including a symlinked one, and never writes", async () => {
  const { root, base } = await sandbox();
  try {
    await applySkillCommand(put("notes"), root);
    const get = (s: string): SkillCommand => ({ id: "g", agentId: "a", runtime: "claude", op: "get", skill: s });
    assert.deepEqual(await applySkillCommand(get("notes"), root), { ok: true, message: "read", content: body("notes") });
    const shared = join(base, "shared");
    await mkdir(shared);
    await writeFile(join(shared, "SKILL.md"), body("linked"));
    await symlink(shared, join(root, "linked"), "junction");
    assert.equal((await applySkillCommand(get("linked"), root)).content, body("linked"));
    assert.equal((await applySkillCommand(get("missing"), root)).ok, false);
    assert.equal((await applySkillCommand(get("../x"), root)).ok, false);
    await writeFile(join(root, "notes", "SKILL.md"), "x".repeat(17000));
    assert.equal((await applySkillCommand(get("notes"), root)).ok, false);
    // The Hub's admin setting raises the limit.
    assert.equal((await applySkillCommand(get("notes"), root, 128 * 1024)).ok, true);
    assert.equal((await applySkillCommand(get("notes"), root, 20000)).content?.length, 17000);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("poke polls at once and coalesces pokes that arrive during a poll", async () => {
  const { startSkillPoller, watchSkillWake } = await import("./executor.js");
  let claims = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const poller = startSkillPoller(
    { claim: async () => { claims++; if (claims === 1) await gate; return []; }, finish: async () => {} },
    () => [{ runtime: "claude", rootFor: () => undefined }],
    undefined,
    3_600_000,
  );
  try {
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(claims, 1, "the first poll is running");
    poller.poke();
    poller.poke();
    poller.poke();
    release();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(claims, 2, "three pokes during a poll collapse into one more");
    poller.poke();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(claims, 3);
  } finally {
    poller.stop();
  }
});

test("the claim's read limit and poll interval reach the executor", async () => {
  const { root, base } = await sandbox();
  try {
    await applySkillCommand(put("big"), root);
    await writeFile(join(root, "big", "SKILL.md"), "y".repeat(40000));
    const claimed = Object.assign([{ id: "1", agentId: "a", runtime: "claude" as const, op: "get" as const, skill: "big" }], { maxReadBytes: 65536, pollSeconds: 90 });
    const done: Array<{ ok: boolean; len: number }> = [];
    let seen: number | undefined;
    await runSkillCommands(
      { claim: async () => claimed, finish: async (_id, ok, _m, content) => void done.push({ ok, len: content?.length ?? 0 }) },
      [{ runtime: "claude", rootFor: () => root }],
      undefined,
      (l) => { seen = l.pollSeconds; },
    );
    assert.deepEqual(done, [{ ok: true, len: 40000 }]);
    assert.equal(seen, 90);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a read-only target answers get and refuses put and delete", async () => {
  const { root, base } = await sandbox();
  try {
    await applySkillCommand(put("keep"), root);
    const cmds: SkillCommand[] = [
      { id: "1", agentId: "a", runtime: "claude", op: "get", skill: "keep" },
      { id: "2", agentId: "a", runtime: "claude", op: "delete", skill: "keep" },
    ];
    const done: boolean[] = [];
    await runSkillCommands(
      { claim: async () => Object.assign([...cmds]), finish: async (_i, ok) => void done.push(ok) },
      [{ runtime: "claude", rootFor: () => root, readOnly: true }],
    );
    assert.deepEqual(done, [true, false]);
    assert.ok(existsSync(join(root, "keep", "SKILL.md")));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a settings read in the same claim finishes before a model catalog", async () => {
  const order: string[] = [];
  const cmds = [
    { id: "m", agentId: "a", runtime: "claude" as const, op: "config-models" as const, skill: "config" },
    { id: "g", agentId: "a", runtime: "claude" as const, op: "config-get" as const, skill: "config" },
  ];
  await runSkillCommands(
    { claim: async () => Object.assign([...cmds]), finish: async (id) => void order.push(id) },
    [{ runtime: "claude", rootFor: () => "/tmp/superlink-no-such-root" }],
  );
  assert.deepEqual(order, ["g", "m"]);
});

test("watchSkillWake pokes on wake events, ignores keepalives, and reconnects", async () => {
  const enc = new TextEncoder();
  let opens = 0;
  let pokes = 0;
  const open = async (): Promise<Response> => {
    opens++;
    const body = opens === 1 ? [": ping\n\n", "event: wake\ndata: {}\n\n", "event: wake\nda", "ta: {}\n\n"] : [];
    return new Response(
      new ReadableStream({
        start(c) {
          for (const b of body) c.enqueue(enc.encode(b));
          c.close();
        },
      }),
      { status: 200 },
    );
  };
  const stop = watchSkillWake(open, () => pokes++, undefined, 5);
  await new Promise((r) => setTimeout(r, 80));
  stop();
  assert.equal(pokes, 2);
  assert.ok(opens >= 2, "reconnected after the stream ended");
});

test("afterWrite runs before the result is delivered, and only for successful writes", async () => {
  const { root, base } = await sandbox();
  try {
    const order: string[] = [];
    const cmds = [put("ok1"), { ...put("ok2"), id: "d" }, { ...del("nope"), id: "e" }, { id: "g", agentId: "a", runtime: "claude", op: "get", skill: "ok1" } as SkillCommand];
    const io = {
      claim: async () => Object.assign([...cmds], {}),
      finish: async (id: string) => void order.push(`finish:${id}`),
    };
    await runSkillCommands(io as never, [{ runtime: "claude", readOnly: false, rootFor: () => root, afterWrite: async () => void order.push("refresh") }]);
    assert.deepEqual(order, ["refresh", "finish:c", "refresh", "finish:d", "finish:e", "finish:g"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("writes follow the Hub unless this machine overrides it", async () => {
  const { root, base } = await sandbox();
  try {
    const run = async (writeEnabled: boolean | undefined, readOnly: boolean | undefined): Promise<string[]> => {
      const out: string[] = [];
      const cmds = Object.assign([put("w1"), { ...put("w1"), id: "g", op: "get" as const }], writeEnabled === undefined ? {} : { writeEnabled });
      await runSkillCommands(
        { claim: async () => cmds, finish: async (_id, ok, m) => void out.push(`${ok}:${m}`) },
        [{ runtime: "claude", rootFor: () => root, ...(readOnly === undefined ? {} : { readOnly }) }],
      );
      return out;
    };
    assert.match((await run(false, undefined))[0]!, /^false:skill changes are turned off in the admin settings/);
    assert.match((await run(undefined, undefined))[0]!, /^false:skill changes are turned off/);
    assert.match((await run(true, true))[0]!, /^false:writes are off on this machine/);
    assert.match((await run(false, false))[0]!, /^true:/);
    assert.equal(existsSync(join(root, "w1")), true);
    await rm(join(root, "w1"), { recursive: true });
    assert.match((await run(true, undefined))[0]!, /^true:/);
    assert.match((await run(false, undefined))[1]!, /^true:|^false:/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("writeOverride reads the local veto and force flags", () => {
  assert.deepEqual(writeOverride({}), {});
  assert.deepEqual(writeOverride({ OPENCLAW_SUPERLINK_SKILL_WRITE: "0" }), { readOnly: true });
  assert.deepEqual(writeOverride({ OPENCLAW_SUPERLINK_SKILL_WRITE: "1" }), { readOnly: false });
});

test("settings reads run together with a change and every command is still answered once", async () => {
  const { root, base } = await sandbox();
  try {
    const done: string[] = [];
    const cmds: SkillCommand[] = [
      { id: "r1", agentId: "claude-code", runtime: "claude", op: "config-get", skill: "" },
      { ...put("notes"), id: "w1", agentId: "claude-code" },
      { id: "r2", agentId: "claude-code", runtime: "claude", op: "config-get", skill: "" },
      { id: "r3", agentId: "claude-code", runtime: "claude", op: "config-get", skill: "" },
      { id: "r4", agentId: "claude-code", runtime: "claude", op: "config-get", skill: "" },
      { id: "r5", agentId: "claude-code", runtime: "claude", op: "config-get", skill: "" },
    ];
    const n = await runSkillCommands(
      { claim: async () => cmds, finish: async (id) => void done.push(id) },
      [{ runtime: "claude", readOnly: false, writeEnabled: true, rootFor: () => root, configFile: join(base, "settings.json") } as never],
    );
    assert.equal(n, 6);
    assert.deepEqual([...done].sort(), ["r1", "r2", "r3", "r4", "r5", "w1"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
