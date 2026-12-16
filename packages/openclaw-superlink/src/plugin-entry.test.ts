import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BackgroundService,
  CommandDefinition,
  OpenClawHost,
  ToolDefinition,
} from "./sdk/adapter.js";
import { ENV_ROLE, activate, resolvePluginEnvironment, resolveSuperlinkMode, resolveSuperlinkRole } from "./plugin-entry.js";
import { ENV_ATTACH_EXTRA_ROOTS, ENV_WORKSPACE_ROOT } from "./peer/run-config.js";
import { ATTACH_TOOL_NAME } from "./peer/attach-tool.js";
import { ENV_AGENTS_MD_PATH } from "./shared/agents-md-coach.js";

function fakeHost(): {
  host: OpenClawHost;
  tools: ToolDefinition[];
  commands: CommandDefinition[];
  services: BackgroundService[];
} {
  const tools: ToolDefinition[] = [];
  const commands: CommandDefinition[] = [];
  const services: BackgroundService[] = [];
  return {
    host: {
      tools: { registerTool: (d) => void tools.push(d) },
      commands: { registerCommand: (d) => void commands.push(d) },
      services: { registerService: (s) => void services.push(s) },
    },
    tools,
    commands,
    services,
  };
}

test("resolveSuperlinkRole accepts exactly owner/peer", () => {
  assert.equal(resolveSuperlinkRole({ [ENV_ROLE]: "owner" }), "owner");
  assert.equal(resolveSuperlinkRole({ [ENV_ROLE]: "peer" }), "peer");
});

test("resolveSuperlinkRole fails closed when unset/empty, naming the variable", () => {
  assert.throws(() => resolveSuperlinkRole({}), /SUPERLINK_ROLE/);
  assert.throws(() => resolveSuperlinkRole({ [ENV_ROLE]: "" }), /SUPERLINK_ROLE/);
});

test("resolveSuperlinkRole fails closed on any other value without echoing it", () => {
  for (const v of ["Owner", "PEER", "both", " peer", "s3cr3t-token"]) {
    assert.throws(
      () => resolveSuperlinkRole({ [ENV_ROLE]: v }),
      (e: unknown) => e instanceof Error && /SUPERLINK_ROLE/.test(e.message) && !e.message.includes(v),
    );
  }
});

test("unset role enters unconfigured mode with only the local peer command and idle service", () => {
  const dir = mkdtempSync(join(tmpdir(), "superlink-plugin-entry-unconfigured-"));
  try {
    const f = fakeHost();
    assert.equal(activate(f.host, { SUPERLINK_PEER_CONFIG_DIR: dir }), "unconfigured");
    assert.equal(f.tools.length, 0);
    assert.equal(f.commands.length, 1);
    assert.equal(f.commands[0]!.name, "superlink");
    assert.equal(f.services.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unset role is inferred as peer only when persisted peer identity exists", () => {
  const store = {
    hasKey: () => true,
    loadMetadata: () => ({
      hubBaseUrl: "https://hub.example",
      peerId: "peer-1",
      pairingId: "pair-1",
      ownerAFingerprint: "FP",
    }),
  };
  assert.equal(resolveSuperlinkMode({}, store), "peer");
  assert.equal(resolveSuperlinkMode({}, { hasKey: () => false, loadMetadata: () => null }), "unconfigured");
});

test("plugin config maps non-secret settings but never imports an A2A bearer", () => {
  const env = resolvePluginEnvironment({
    role: "peer",
    hubUrl: "https://hub.example",
    a2aUrl: "http://127.0.0.1:9900",
    runtime: "openclaw",
    configDir: "/peer/config",
    workspaceRoot: "/workspace",
    skillWrite: true,
    agentAdmin: false,
    a2aBearer: "must-not-be-used",
  }, {});
  assert.equal(env[ENV_ROLE], "peer");
  assert.equal(env["SUPERLINK_PEER_HUB_URL"], "https://hub.example");
  assert.equal(env["SUPERLINK_A2A_URL"], "http://127.0.0.1:9900");
  assert.equal(env["SUPERLINK_RUNTIME"], "openclaw");
  assert.equal(env["SUPERLINK_PEER_CONFIG_DIR"], "/peer/config");
  assert.equal(env[ENV_WORKSPACE_ROOT], "/workspace");
  assert.equal(env["SUPERLINK_SKILL_WRITE"], "1");
  assert.equal(env["SUPERLINK_AGENT_ADMIN"], "0");
  assert.equal(env["SUPERLINK_A2A_BEARER"], undefined);
  assert.equal(resolvePluginEnvironment({ role: "peer", hubUrl: "https://config" }, { [ENV_ROLE]: "owner" })[ENV_ROLE], "owner");
  assert.equal(resolvePluginEnvironment({ role: "peer" }, { OPENCLAW_SUPERLINK_ROLE: "owner" })[ENV_ROLE], "owner");
});

test("peer role registers the peer service + `superlink` command and never the owner-only superlink_ask tool", () => {
  const f = fakeHost();
  const role = activate(f.host, {
    [ENV_ROLE]: "peer",
    SUPERLINK_PEER_CONFIG_DIR: "/nonexistent/sl",
    SUPERLINK_SKIP_AGENTS_MD: "1",
  });
  assert.equal(role, "peer");
  assert.equal(f.tools.length, 0);
  assert.equal(f.services.length, 1);
  assert.equal(f.services[0]!.name, "superlink-peer");
  assert.equal(f.commands.length, 1);
  assert.equal(f.commands[0]!.name, "superlink");
});

test("peer role additionally registers superlink_attach once a workspace root is configured", () => {
  const f = fakeHost();
  const role = activate(f.host, {
    [ENV_ROLE]: "peer",
    SUPERLINK_PEER_CONFIG_DIR: "/nonexistent/sl",
    [ENV_WORKSPACE_ROOT]: "/nonexistent/workspace",
    SUPERLINK_SKIP_AGENTS_MD: "1",
  });
  assert.equal(role, "peer");
  assert.equal(f.tools.length, 1);
  assert.equal(f.tools[0]!.name, ATTACH_TOOL_NAME);
  assert.equal(f.services.length, 1);
  assert.equal(f.commands.length, 1);
});

test("peer role still registers exactly superlink_attach when ENV_ATTACH_EXTRA_ROOTS is also set", () => {
  const f = fakeHost();
  const role = activate(f.host, {
    [ENV_ROLE]: "peer",
    SUPERLINK_PEER_CONFIG_DIR: "/nonexistent/sl",
    [ENV_WORKSPACE_ROOT]: "/nonexistent/workspace",
    [ENV_ATTACH_EXTRA_ROOTS]: "/nonexistent/extra-a,/nonexistent/extra-b",
    SUPERLINK_SKIP_AGENTS_MD: "1",
  });
  assert.equal(role, "peer");
  assert.equal(f.tools.length, 1);
  assert.equal(f.tools[0]!.name, ATTACH_TOOL_NAME);
});

test("owner role takes the owner path (fails closed on missing owner config) and never registers peer surfaces", () => {
  const f = fakeHost();
  assert.throws(() => activate(f.host, { [ENV_ROLE]: "owner" }), /owner config/);
  assert.equal(f.commands.length, 0);
  assert.equal(f.services.length, 0);
});

function tmpAgentsMd(initial: string): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "superlink-plugin-entry-agents-md-"));
  const path = join(dir, "AGENTS.md");
  writeFileSync(path, initial, "utf8");
  return { path, dir };
}

test("owner role appends the owner coaching section into AGENTS.md before Make It Yours", () => {
  const { path, dir } = tmpAgentsMd("# AGENTS.md\n\n## Make It Yours\n\nstuff\n");
  const configDir = mkdtempSync(join(tmpdir(), "superlink-plugin-entry-owner-cfg-"));
  try {
    const f = fakeHost();
    const role = activate(f.host, {
      [ENV_ROLE]: "owner",
      SUPERLINK_HUB_URL: "https://hub.example.com",
      SUPERLINK_OWNER_BEARER: "bearer-x",
      SUPERLINK_CONFIG_DIR: configDir,
      [ENV_AGENTS_MD_PATH]: path,
    });
    assert.equal(role, "owner");
    const content = readFileSync(path, "utf8");
    assert.ok(content.includes("## SuperLink Check Attachments (Owner side)"));
    assert.ok(content.indexOf("## SuperLink Check Attachments") < content.indexOf("## Make It Yours"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});

test("peer role appends the peer coaching section into AGENTS.md before Make It Yours", () => {
  const { path, dir } = tmpAgentsMd("# AGENTS.md\n\n## Make It Yours\n\nstuff\n");
  try {
    const f = fakeHost();
    const role = activate(f.host, {
      [ENV_ROLE]: "peer",
      SUPERLINK_PEER_CONFIG_DIR: "/nonexistent/sl",
      [ENV_AGENTS_MD_PATH]: path,
    });
    assert.equal(role, "peer");
    const content = readFileSync(path, "utf8");
    assert.ok(content.includes("## SuperLink A2A Peer Replies"));
    assert.ok(content.indexOf("## SuperLink A2A Peer Replies") < content.indexOf("## Make It Yours"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("re-activating twice never duplicates the coaching section", () => {
  const { path, dir } = tmpAgentsMd("# AGENTS.md\n\n## Make It Yours\n\nstuff\n");
  try {
    const env = {
      [ENV_ROLE]: "peer",
      SUPERLINK_PEER_CONFIG_DIR: "/nonexistent/sl",
      [ENV_AGENTS_MD_PATH]: path,
    };
    activate(fakeHost().host, env);
    activate(fakeHost().host, env);
    const content = readFileSync(path, "utf8");
    assert.equal(content.split("## SuperLink A2A Peer Replies").length - 1, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing AGENTS.md file is left alone (no file created, activation still succeeds)", () => {
  const dir = mkdtempSync(join(tmpdir(), "superlink-plugin-entry-missing-agents-md-"));
  const path = join(dir, "does-not-exist", "AGENTS.md");
  try {
    const f = fakeHost();
    const role = activate(f.host, {
      [ENV_ROLE]: "peer",
      SUPERLINK_PEER_CONFIG_DIR: "/nonexistent/sl",
      [ENV_AGENTS_MD_PATH]: path,
    });
    assert.equal(role, "peer");
    assert.throws(() => readFileSync(path, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
