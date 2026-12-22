import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_A2A_BASE_URL } from "./a2a-adapter.js";
import { ENV_A2A_BEARER } from "./run-config.js";
import { AGENT_ENV_FILE, saveAgentEnv, type ExecFn } from "./autostart.js";
import { agentSignature, applyRuntimeDefaults, provisionLocalAgent, runtimeDefaults, syncAgentEnv, type LocalAgentIO } from "./local-agent.js";

const TOKEN = "t".repeat(64);

function setup(env: Record<string, string | undefined> = {}, listening: string[] = [], execCode = 0) {
  const dir = mkdtempSync(join(tmpdir(), "superlink-local-agent-"));
  const calls: string[][] = [];
  const exec: ExecFn = async (file, args) => {
    calls.push([file, ...args]);
    return { code: execCode, out: "" };
  };
  const io: LocalAgentIO = { env, configDir: dir, probe: async (u) => listening.includes(u), exec, newToken: () => TOKEN };
  return { io, dir, calls, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("OpenClaw on this machine: token created, registered in OpenClaw and saved privately", async () => {
  const s = setup({}, ["http://127.0.0.1:18789"]);
  try {
    const r = await provisionLocalAgent(s.io);
    assert.deepEqual(r, { ready: true, url: "http://127.0.0.1:18789", kind: "openclaw", how: "registered", saved: true });
    assert.deepEqual(s.calls.map((c) => c.slice(0, 4).join(" ")), [
      "openclaw --version",
      "openclaw config set channels.a2a.enabled",
      "openclaw config set channels.a2a.peers.superlink.token",
    ]);
    assert.equal(s.calls[2]![4], TOKEN);
    const saved = readFileSync(join(s.dir, AGENT_ENV_FILE), "utf8");
    assert.match(saved, new RegExp(`${ENV_A2A_BASE_URL}=http://127.0.0.1:18789`));
    assert.match(saved, new RegExp(`${ENV_A2A_BEARER}=${TOKEN}`));
    assert.match(saved, /SUPERLINK_RUNTIME=openclaw/);
    if (process.platform !== "win32") assert.equal(statSync(join(s.dir, AGENT_ENV_FILE)).mode & 0o077, 0);
    assert.equal(s.io.env[ENV_A2A_BEARER], TOKEN);
  } finally {
    s.done();
  }
});

test("already configured (env): nothing is registered or written", async () => {
  const s = setup({ [ENV_A2A_BASE_URL]: "http://127.0.0.1:18789", [ENV_A2A_BEARER]: "mine" }, ["http://127.0.0.1:18789"]);
  try {
    const r = await provisionLocalAgent(s.io);
    assert.equal(r.ready && r.how, "configured");
    assert.equal(r.ready && r.saved, false);
    assert.equal(s.calls.length, 0);
  } finally {
    s.done();
  }
});

test("a second join reuses the saved settings and does not create another token", async () => {
  const s = setup({}, ["http://127.0.0.1:18789"]);
  try {
    saveAgentEnv(s.dir, { [ENV_A2A_BASE_URL]: "http://127.0.0.1:18789", [ENV_A2A_BEARER]: "kept" });
    const r = await provisionLocalAgent(s.io);
    assert.equal(r.ready && r.how, "configured");
    assert.equal(s.calls.length, 0);
    assert.equal(s.io.env[ENV_A2A_BEARER], "kept");
  } finally {
    s.done();
  }
});

test("Hermes: URL by detection, bearer from its own A2A_BEARER_TOKEN, no OpenClaw command run", async () => {
  const s = setup({ A2A_BEARER_TOKEN: "hermes-secret" }, ["http://127.0.0.1:9900"]);
  try {
    const r = await provisionLocalAgent(s.io);
    assert.deepEqual(r, { ready: true, url: "http://127.0.0.1:9900", kind: "hermes", how: "adopted", saved: true });
    assert.equal(s.calls.length, 0);
    assert.match(readFileSync(join(s.dir, AGENT_ENV_FILE), "utf8"), /SUPERLINK_RUNTIME=hermes/);
  } finally {
    s.done();
  }
});

test("Hermes without a bearer: not ready, and the reason names the variable but not any value", async () => {
  const s = setup({}, ["http://127.0.0.1:9900"]);
  try {
    const r = await provisionLocalAgent(s.io);
    assert.equal(r.ready, false);
    assert.match(!r.ready ? r.reason : "", /A2A_BEARER_TOKEN/);
    assert.equal(s.calls.length, 0);
  } finally {
    s.done();
  }
});

test("any other A2A agent: its URL plus a bearer is enough, nothing is guessed or registered", async () => {
  const s = setup({ [ENV_A2A_BASE_URL]: "http://10.0.0.5:8080", [ENV_A2A_BEARER]: "x" });
  try {
    const r = await provisionLocalAgent(s.io);
    assert.equal(r.ready && r.kind, undefined);
    assert.equal(r.ready && r.how, "configured");
  } finally {
    s.done();
  }
});

test("no agent found: not ready, tells where it looked and how to give the address", async () => {
  const s = setup();
  try {
    const r = await provisionLocalAgent(s.io);
    assert.equal(r.ready, false);
    const reason = !r.ready ? r.reason : "";
    assert.match(reason, /18789/);
    assert.match(reason, /9900/);
    assert.match(reason, /--a2a-url/);
  } finally {
    s.done();
  }
});

test("OpenClaw listening but the command is missing: not ready, nothing saved, no token invented", async () => {
  const s = setup({}, ["http://127.0.0.1:18789"], 127);
  try {
    const r = await provisionLocalAgent(s.io);
    assert.equal(r.ready, false);
    assert.equal(s.calls.length, 1); // only --version
    assert.throws(() => statSync(join(s.dir, AGENT_ENV_FILE)));
  } finally {
    s.done();
  }
});

test("a refusal from OpenClaw never echoes the token", async () => {
  const s = setup({}, ["http://127.0.0.1:18789"]);
  try {
    let n = 0;
    s.io.exec = async () => (++n <= 2 ? { code: 0, out: "" } : { code: 1, out: `bad value ${TOKEN}` });
    const r = await provisionLocalAgent(s.io);
    assert.equal(r.ready, false);
    assert.equal(JSON.stringify(r).includes(TOKEN), false);
  } finally {
    s.done();
  }
});

test("SUPERLINK_OPENCLAW_CMD points at a differently named launcher", async () => {
  const s = setup({ SUPERLINK_OPENCLAW_CMD: "node /app/openclaw.mjs" }, ["http://127.0.0.1:18789"]);
  try {
    await provisionLocalAgent(s.io);
    assert.deepEqual(s.calls[0], ["node", "/app/openclaw.mjs", "--version"]);
    assert.deepEqual(s.calls[1]!.slice(0, 3), ["node", "/app/openclaw.mjs", "config"]);
  } finally {
    s.done();
  }
});

test("syncAgentEnv keeps operator values, refreshes its own, and the signature hides the token", () => {
  const dir = mkdtempSync(join(tmpdir(), "superlink-sync-"));
  try {
    const env: Record<string, string | undefined> = { [ENV_A2A_BEARER]: "operator" };
    const owned = new Set<string>();
    writeFileSync(join(dir, AGENT_ENV_FILE), `${ENV_A2A_BASE_URL}=http://127.0.0.1:18789\n${ENV_A2A_BEARER}=file-one\n`);
    syncAgentEnv(env, dir, owned);
    assert.equal(env[ENV_A2A_BASE_URL], "http://127.0.0.1:18789");
    assert.equal(env[ENV_A2A_BEARER], "operator");
    writeFileSync(join(dir, AGENT_ENV_FILE), `${ENV_A2A_BASE_URL}=http://127.0.0.1:9900\n`);
    syncAgentEnv(env, dir, owned);
    assert.equal(env[ENV_A2A_BASE_URL], "http://127.0.0.1:9900");
    assert.equal(agentSignature(env).includes("operator"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtimeDefaults knows where OpenClaw and Hermes keep settings and skills; claude/codex are left to host inventory", () => {
  const oc = runtimeDefaults({ SUPERLINK_RUNTIME: "openclaw", OPENCLAW_STATE_DIR: "/state" }, () => true);
  assert.equal(oc?.configFile, join("/state", "openclaw.json"));
  assert.equal(oc?.skillsDir, join("/state", "skills"));
  assert.equal(runtimeDefaults({ SUPERLINK_RUNTIME: "openclaw", OPENCLAW_STATE_DIR: "/state" }, () => false)?.configFile, undefined);
  const hm = runtimeDefaults({ SUPERLINK_RUNTIME: "hermes", HERMES_HOME: "/h" }, () => true);
  assert.equal(hm?.configFile, join("/h", "config.yaml"));
  assert.equal(hm?.skillsDir, join("/h", "skills"));
  assert.equal(runtimeDefaults({ SUPERLINK_RUNTIME: "claude" }), undefined);
  assert.equal(runtimeDefaults({}), undefined);
});

test("applyRuntimeDefaults never overrides what the operator set", () => {
  const env: Record<string, string | undefined> = {
    SUPERLINK_RUNTIME: "hermes", HERMES_HOME: "/h", SUPERLINK_SKILLS_DIR: "/mine",
  };
  applyRuntimeDefaults(env);
  assert.equal(env["SUPERLINK_SKILLS_DIR"], "/mine");
  const env2: Record<string, string | undefined> = { SUPERLINK_RUNTIME: "hermes", HERMES_HOME: "/h" };
  applyRuntimeDefaults(env2);
  assert.equal(env2["SUPERLINK_SKILLS_DIR"], join("/h", "skills"));
});
