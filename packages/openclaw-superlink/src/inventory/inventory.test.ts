import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { parseFrontmatter, scanAgentFiles, scanSkillsDir, type FsLike } from "./skills.js";
import { collectHostInventory, reportHostInventory } from "./host.js";
import { collectOwnerAgents, workspaceSkillsDir } from "../owner/agent-report.js";
import { agentsFromCard } from "../peer/agent-report.js";

type Node = { dirs?: Record<string, Node>; files?: Record<string, string> };

function memFs(root: Node): FsLike {
  const find = (path: string): Node | undefined => {
    let cur: Node | undefined = root;
    for (const part of path.split(/[\\/]/).filter(Boolean)) cur = cur?.dirs?.[part];
    return cur;
  };
  return {
    async readdir(path) {
      const n = find(path);
      if (!n) throw new Error("ENOENT");
      return [
        ...Object.keys(n.dirs ?? {}).map((name) => ({ name, isDirectory: () => true, isFile: () => false })),
        ...Object.keys(n.files ?? {}).map((name) => ({ name, isDirectory: () => false, isFile: () => true })),
      ];
    },
    async readHead(path) {
      const parts = path.split(/[\\/]/).filter(Boolean);
      const file = parts.pop() as string;
      const text = find(parts.join("/"))?.files?.[file];
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
  };
}

test("parseFrontmatter reads name and description, incl. folded scalars", () => {
  assert.deepEqual(parseFrontmatter("---\nname: pg\ndescription: \"Administer DB\"\nlicense: MIT\n---\nbody"), {
    name: "pg",
    description: "Administer DB",
  });
  assert.deepEqual(parseFrontmatter("---\nname: x\ndescription: >\n  one\n  two\n---\n"), { name: "x", description: "one two" });
  assert.deepEqual(parseFrontmatter("no front matter"), {});
});

test("scanSkillsDir lists SKILL.md dirs, ignores others and missing dirs", async () => {
  const fs = memFs({
    dirs: {
      skills: {
        dirs: {
          alpha: { files: { "SKILL.md": "---\nname: alpha\ndescription: first\n---\nSECRET BODY" } },
          beta: { files: { "SKILL.md": "# no frontmatter" } },
          empty: {},
          ".hidden": { files: { "SKILL.md": "---\nname: h\n---" } },
        },
        files: { "README.md": "x" },
      },
    },
  });
  const got = await scanSkillsDir("skills", fs);
  assert.deepEqual(got, [{ name: "alpha", description: "first" }, { name: "beta" }]);
  assert.ok(!JSON.stringify(got).includes("SECRET"));
  assert.deepEqual(await scanSkillsDir("nope", fs), []);
});

test("scanAgentFiles reads *.md subagents", async () => {
  const fs = memFs({ dirs: { agents: { files: { "coder.md": "---\nname: coder\ndescription: writes code\n---\n", "x.txt": "n" } } } });
  assert.deepEqual(await scanAgentFiles("agents", fs), [{ file: "coder", name: "coder", description: "writes code" }]);
});

test("collectHostInventory builds claude and codex agents and reports per runtime", async () => {
  const fs = memFs({
    dirs: {
      home: {
        dirs: {
          ".claude": {
            dirs: {
              skills: { dirs: { pg: { files: { "SKILL.md": "---\nname: pg\ndescription: db\n---" } } } },
              agents: { files: { "qa-reviewer.md": "---\nname: qa-reviewer\ndescription: reviews\n---" } },
            },
          },
          ".codex": { dirs: { skills: { dirs: { fmt: { files: { "SKILL.md": "---\nname: fmt\n---" } } } } } },
        },
      },
    },
  });
  const inv = await collectHostInventory("home", fs);
  assert.equal(inv.claude[0]?.id, "claude-code");
  assert.deepEqual(inv.claude[0]?.skills, [{ name: "pg", description: "db" }]);
  assert.equal(inv.claude[1]?.id, "claude-qa-reviewer");
  assert.deepEqual(inv.claude[1]?.skills, [{ name: "pg", description: "db" }]);
  assert.deepEqual(inv.codex[0]?.skills, [{ name: "fmt" }]);
  const calls: Array<[string | undefined, number]> = [];
  await reportHostInventory({ reportOwnerAgents: async (a, r) => void calls.push([r, a.length]) }, inv);
  assert.deepEqual(calls, [["claude", 2], ["codex", 1]]);
});

test("collectOwnerAgents attaches workspace skills and globally enabled ones", async () => {
  const fs = memFs({ dirs: { ws: { dirs: { skills: { dirs: { mine: { files: { "SKILL.md": "---\nname: mine\ndescription: d\n---" } } } } } } } });
  const got = await collectOwnerAgents(
    { agents: { entries: { main: { workspace: "ws" }, other: {} } }, skills: { entries: { web: { enabled: true }, off: { enabled: false } } } },
    fs,
  );
  assert.deepEqual(got, [
    { id: "main", name: "", skills: [{ name: "mine", description: "d" }, { name: "web" }] },
    { id: "other", name: "", skills: [{ name: "web" }] },
  ]);
});

test("an OpenClaw skill command uses that agent's workspace, not the shared folder", () => {
  const config = { agents: { entries: { main: { workspace: "/w/main" }, bob: {} } } };
  assert.equal(workspaceSkillsDir(config, "main", "/shared"), join("/w/main", "skills"));
  assert.equal(workspaceSkillsDir(config, "bob", "/shared"), "/shared");
});

test("agentsFromCard carries the card's skills", () => {
  const got = agentsFromCard({ name: "Hermes Agent", skills: [{ id: "a", name: "Search", description: "find\nthings" }, { id: "b" }, 5] });
  assert.deepEqual(got[0]?.skills, [{ name: "Search", description: "find things" }, { name: "b" }]);
});

test("PeerAgentReporter appends host inventory agents with their own runtime", async () => {
  const { PeerAgentReporter } = await import("../peer/agent-report.js");
  let sent: unknown;
  const r = new PeerAgentReporter({
    a2aBaseUrl: "http://x",
    bearer: "b",
    peerId: "p",
    privateKey: undefined as never,
    hub: { reportPeerAgents: async (p) => void (sent = p.agents) },
    extraAgents: async () => [{ id: "claude-code", name: "Claude Code", runtime: "claude" }],
    fetch: (async () => new Response(JSON.stringify({ name: "Hermes" }))) as typeof fetch,
  });
  await r.reportOnce();
  assert.deepEqual(sent, [{ id: "Hermes", name: "Hermes" }, { id: "claude-code", name: "Claude Code", runtime: "claude" }]);
});

test("scanSkillsDir descends one category level", async () => {
  const fs = memFs({ dirs: { s: { dirs: { apple: { dirs: { notes: { files: { "SKILL.md": "---\nname: apple-notes\n---" } } } } } } } });
  assert.deepEqual(await scanSkillsDir("s", fs), [{ name: "apple-notes" }]);
});
