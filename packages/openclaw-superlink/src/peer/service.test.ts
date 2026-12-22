import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ed25519FromSeed, type Ed25519KeyPair } from "../crypto/keys.js";
import { ENV_HUB_URL, ENV_ALLOW_INSECURE_HUB, type PeerIdentityStore, type PeerPairingMetadata } from "./identity.js";
import type { PeerConnection, PeerConnectionConfig } from "./wss-client.js";
import { ENV_A2A_BASE_URL, type FetchLike as A2aFetchLike } from "./a2a-adapter.js";
import { ENV_A2A_BEARER, ENV_WORKSPACE_ROOT } from "./run-config.js";
import { FileAttachStore } from "./attach-store.js";
import type { AttachmentRef } from "../protocol/attachment.js";
import type { Envelope } from "../protocol/envelope.js";
import type { HubClient, DownloadAttachmentAsPeerParams } from "../hub-client/client.js";
import { PeerRuntime, PEER_SERVICE_NAME, type IntervalApi, type PeerRuntimeDeps } from "./service.js";

const BEARER = "super-secret-a2a-bearer";
const HUB_URL = "https://hub.example";
const PIN = { [ENV_HUB_URL]: HUB_URL };
const FULL_ENV = { [ENV_A2A_BASE_URL]: "http://127.0.0.1:4000", [ENV_A2A_BEARER]: BEARER, ...PIN };

const META: PeerPairingMetadata = {
  hubBaseUrl: HUB_URL,
  peerId: "peer-1",
  pairingId: "pair-1",
  ownerAFingerprint: "FP-A",
  state: "active",
};

class FakeStore {
  readonly configDir: string;
  meta: PeerPairingMetadata | null = null;
  keyPair: Ed25519KeyPair | null = null;
  hubPin: string | undefined;
  loadThrows = false;
  constructor(configDir = "/nonexistent/superlink-test") {
    this.configDir = configDir;
  }
  hasKey(): boolean {
    return this.keyPair !== null;
  }
  loadKeyPair(): Ed25519KeyPair | null {
    if (this.loadThrows) throw new Error("corrupt key material 0xDEADBEEF");
    return this.keyPair;
  }
  loadMetadata(): PeerPairingMetadata | null {
    return this.meta;
  }
  loadHubPin(): string | undefined {
    return this.hubPin;
  }
  clear(): void {
    this.meta = null;
    this.keyPair = null;
  }
  pair(meta: PeerPairingMetadata = META): void {
    this.meta = meta;
    this.keyPair = ed25519FromSeed(new Uint8Array(32).fill(7));
  }
}

class FakeConn {
  starts = 0;
  stops = 0;
  constructor(readonly cfg: PeerConnectionConfig) {}
  start(): void {
    this.starts++;
  }
  stop(): void {
    this.stops++;
  }
}

class FakeIntervals implements IntervalApi {
  fn: (() => void) | null = null;
  ms = 0;
  cleared = 0;
  setInterval(fn: () => void, ms: number): unknown {
    this.fn = fn;
    this.ms = ms;
    return "handle";
  }
  clearInterval(): void {
    this.cleared++;
    this.fn = null;
  }
  tick(): void {
    this.fn?.();
  }
}

function setup(over: Partial<PeerRuntimeDeps> = {}) {
  const store = new FakeStore();
  const conns: FakeConn[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const timers = new FakeIntervals();
  const runtime = new PeerRuntime({
    store: store as unknown as PeerIdentityStore,
    env: FULL_ENV,
    makeConnection: (cfg) => {
      const c = new FakeConn(cfg);
      conns.push(c);
      return c;
    },
    confirm: () => false,
    display: () => {},
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    timers,
    ...over,
  });
  return { runtime, store, conns, out, err, timers };
}

function allLogs(out: string[], err: string[]): string {
  return [...out, ...err].join("\n");
}

test("service name is stable", () => {
  const { runtime } = setup();
  assert.equal(runtime.name, PEER_SERVICE_NAME);
});

test("start on an unpaired host is a non-error idle state: no throw, no connection, one info line", async () => {
  const { runtime, conns, out, err, timers } = setup();
  await runtime.start();
  assert.equal(conns.length, 0);
  assert.equal(runtime.connected, false);
  assert.equal(err.length, 0);
  assert.equal(out.length, 1);
  assert.match(out[0]!, /not paired/);
  timers.tick();
  timers.tick();
  assert.equal(out.length, 1);
});

test("a peer whose local agent was saved by `join` (agent.env) connects without any env or restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superlink-svc-agent-"));
  try {
    writeFileSync(join(dir, "agent.env"), `${ENV_A2A_BASE_URL}=http://127.0.0.1:18789\n${ENV_A2A_BEARER}=saved-by-join\n`);
    const store = new FakeStore(dir);
    const conns: FakeConn[] = [];
    const err: string[] = [];
    const timers = new FakeIntervals();
    const runtime = new PeerRuntime({
      store: store as unknown as PeerIdentityStore,
      env: { ...PIN },
      makeConnection: (cfg) => { const c = new FakeConn(cfg); conns.push(c); return c; },
      confirm: () => false,
      display: () => {},
      out: () => {},
      err: (l) => err.push(l),
      timers,
    });
    store.pair();
    await runtime.start();
    assert.equal(conns.length, 1);
    assert.equal(err.join("\n").includes("is not set"), false);
    assert.equal(err.join("\n").includes("saved-by-join"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeProgram(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "sl-bin-"));
  // Windows finds programs through PATHEXT (and has no exec bit); everywhere else the file name is the command.
  const file = join(dir, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(file, process.platform === "win32" ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
  return dir;
}

test("paired hermes runtime reports the agent card and starts skill management", async () => {
  const bin = fakeProgram("hermes");
  const reported: string[] = [];
  const { runtime, store, out } = setup({
    env: {
      ...FULL_ENV,
      PATH: bin,
      SUPERLINK_RUNTIME: "hermes",
      SUPERLINK_SKILLS_DIR: "/tmp/superlink-no-such-skills",
      SUPERLINK_AUTOSTART: "0",
    },
    reportFetch: async () => new Response(JSON.stringify({ name: "Hermes", skills: [{ name: "catatan-uji" }] }), { status: 200, headers: { "content-type": "application/json" } }),
    makeHub: () => ({
      reportPeerAgents: async (p: { agents: { name: string }[] }) => {
        reported.push(...p.agents.map((a) => a.name));
        return { count: p.agents.length };
      },
      claimPeerSkillCommands: async () => Object.assign([], { autostart: false }),
      finishPeerSkillCommand: async () => {},
      reportPeerServiceState: async () => {},
    }) as unknown as HubClient,
  });
  store.pair();
  try {
    await runtime.start();
    assert.match(out.join("\n"), /skill management for: hermes/);
    for (let i = 0; i < 20 && reported.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(reported, ["Hermes"]);
  } finally {
    await runtime.stop();
    rmSync(bin, { recursive: true, force: true });
  }
});

test("paired hermes runtime with no hermes program reports no agent and no configuration", async () => {
  const reports: number[] = [];
  const { runtime, store, out, err } = setup({
    env: {
      ...FULL_ENV,
      PATH: "/no/such/bin",
      SUPERLINK_RUNTIME: "hermes",
      SUPERLINK_SKILLS_DIR: "/tmp/superlink-no-such-skills",
      SUPERLINK_AUTOSTART: "0",
    },
    reportFetch: async () => new Response(JSON.stringify({ name: "Hermes", skills: [{ name: "catatan-uji" }] }), { status: 200, headers: { "content-type": "application/json" } }),
    makeHub: () => ({
      reportPeerAgents: async (p: { agents: unknown[] }) => {
        reports.push(p.agents.length);
        return { count: p.agents.length };
      },
      claimPeerSkillCommands: async () => Object.assign([], { autostart: false }),
      finishPeerSkillCommand: async () => {},
      reportPeerServiceState: async () => {},
    }) as unknown as HubClient,
  });
  store.pair();
  try {
    await runtime.start();
    for (let i = 0; i < 20 && reports.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(reports, [0]);
    assert.doesNotMatch(out.join("\n"), /skill management/);
    assert.match(err.join("\n"), /hermes is not installed/);
  } finally {
    await runtime.stop();
  }
});

test("start when paired + A2A env set builds and starts the connection from persisted metadata", async () => {
  const { runtime, store, conns } = setup();
  store.pair();
  await runtime.start();
  assert.equal(conns.length, 1);
  const c = conns[0]!;
  assert.equal(c.starts, 1);
  assert.equal(c.cfg.hubBaseUrl, META.hubBaseUrl);
  assert.equal(c.cfg.peerId, META.peerId);
  assert.equal(c.cfg.privateKey, store.keyPair!.privateKey);
  assert.equal(c.cfg.heartbeatIntervalMs, 30_000);
  assert.deepEqual(c.cfg.backoff, { baseDelayMs: 500, maxDelayMs: 30_000 });
  assert.equal(typeof c.cfg.onInbound, "function");
  assert.equal(runtime.connected, true);
});

test("paired but A2A URL missing: logs a clear error once, stays idle, never throws", async () => {
  const { runtime, store, conns, err, timers } = setup({ env: { [ENV_A2A_BEARER]: BEARER, ...PIN } });
  store.pair();
  await runtime.start();
  timers.tick();
  assert.equal(conns.length, 0);
  assert.equal(err.length, 1);
  assert.match(err[0]!, new RegExp(ENV_A2A_BASE_URL));
});

test("paired but A2A bearer missing: logs a clear error naming the env var, stays idle", async () => {
  const { runtime, store, conns, err } = setup({ env: { [ENV_A2A_BASE_URL]: "http://127.0.0.1:4000", ...PIN } });
  store.pair();
  await runtime.start();
  assert.equal(conns.length, 0);
  assert.equal(err.length, 1);
  assert.match(err[0]!, new RegExp(ENV_A2A_BEARER));
});

test("the A2A bearer never appears in any log line", async () => {
  const { runtime, store, out, err } = setup();
  store.pair();
  await runtime.start();
  await runtime.runCommand(["status"]);
  await runtime.stop();
  assert.doesNotMatch(allLogs(out, err), new RegExp(BEARER));
});

test("a corrupt identity is reported with a fixed secret-free message, not the underlying error", async () => {
  const { runtime, store, conns, err } = setup();
  store.pair();
  store.loadThrows = true;
  await runtime.start();
  assert.equal(conns.length, 0);
  assert.equal(err.length, 1);
  assert.match(err[0]!, /failed to load persisted identity/);
  assert.doesNotMatch(err[0]!, /DEADBEEF/);
});

test("stop is idempotent and stops the live connection + poll exactly once", async () => {
  const { runtime, store, conns, timers } = setup();
  store.pair();
  await runtime.start();
  await runtime.stop();
  await runtime.stop();
  assert.equal(conns[0]!.stops, 1);
  assert.equal(timers.cleared, 1);
  assert.equal(runtime.connected, false);
});

test("start is idempotent: a second start does not open a second connection", async () => {
  const { runtime, store, conns } = setup();
  store.pair();
  await runtime.start();
  await runtime.start();
  assert.equal(conns.length, 1);
});

test("poll brings a started runtime online once a join (e.g. from the CLI process) persists identity", async () => {
  const { runtime, store, conns, timers } = setup({ identityPollMs: 1234 });
  await runtime.start();
  assert.equal(timers.ms, 1234);
  assert.equal(conns.length, 0);
  store.pair();
  timers.tick();
  assert.equal(conns.length, 1);
  assert.equal(conns[0]!.starts, 1);
  timers.tick();
  assert.equal(conns.length, 1);
  assert.equal(conns[0]!.stops, 0);
});

test("poll stops the connection after identity is cleared (leave), and restarts on a changed identity", async () => {
  const { runtime, store, conns, timers } = setup();
  store.pair();
  await runtime.start();
  store.clear();
  timers.tick();
  assert.equal(conns[0]!.stops, 1);
  assert.equal(runtime.connected, false);

  store.pair({ ...META, peerId: "peer-2", pairingId: "pair-2" });
  timers.tick();
  assert.equal(conns.length, 2);
  assert.equal(conns[1]!.cfg.peerId, "peer-2");

  store.pair({ ...META, peerId: "peer-3", pairingId: "pair-3" });
  timers.tick();
  assert.equal(conns[1]!.stops, 1, "old connection replaced on identity change");
  assert.equal(conns[2]!.cfg.peerId, "peer-3");
});

test("identityPollMs: 0 disables polling", async () => {
  const { runtime, timers } = setup({ identityPollMs: 0 });
  await runtime.start();
  assert.equal(timers.fn, null);
});

test("reconcile is a no-op on a runtime the host never started (CLI process never opens a connection)", () => {
  const { runtime, store, conns, out } = setup();
  store.pair();
  runtime.reconcile();
  assert.equal(conns.length, 0);
  assert.equal(out.length, 0);
});

test("runCommand status prints public metadata only", async () => {
  const { runtime, store, out } = setup();
  store.pair();
  const code = await runtime.runCommand(["status"]);
  assert.equal(code, 0);
  const joined = out.join("\n");
  assert.match(joined, /peerId=peer-1/);
  assert.match(joined, /pairingId=pair-1/);
  assert.match(joined, /ownerAFingerprint=FP-A/);
  assert.match(joined, /state=active/);
});

test("runCommand leave clears identity and, in-process, takes a started runtime offline immediately", async () => {
  const { runtime, store, conns } = setup({ identityPollMs: 0 });
  store.pair();
  await runtime.start();
  const code = await runtime.runCommand(["leave"]);
  assert.equal(code, 0);
  assert.equal(store.meta, null);
  assert.equal(conns[0]!.stops, 1);
  assert.equal(runtime.connected, false);
});

test("runCommand join without --token/--hub fails with a usage error and makes no connection", async () => {
  const { runtime, conns, err } = setup();
  const code = await runtime.runCommand(["join"]);
  assert.equal(code, 2);
  assert.match(err.join("\n"), /--token/);
  assert.equal(conns.length, 0);
});

test("runCommand rejects `run` and unknown/missing subcommands with usage (no blocking run mode)", async () => {
  for (const argv of [["run"], ["bogus"], []]) {
    const { runtime, err } = setup();
    const code = await runtime.runCommand(argv);
    assert.equal(code, 2);
    assert.match(err.join("\n"), /usage: openclaw superlink join <KODE> \| link \| manage \[on\|off\] \| status \| leave/);
  }
});

const A2A_ONLY = { [ENV_A2A_BASE_URL]: "http://127.0.0.1:4000", [ENV_A2A_BEARER]: BEARER };

test("paired + A2A env fine but SUPERLINK_PEER_HUB_URL unset: refuses to connect (fail-closed)", async () => {
  const { runtime, store, conns, out, err, timers } = setup({ env: A2A_ONLY });
  store.pair();
  await runtime.start();
  timers.tick();
  assert.equal(conns.length, 0);
  assert.equal(runtime.connected, false);
  assert.equal(err.length, 1, "idle log is emitted once, not per poll");
  assert.match(err[0]!, new RegExp(ENV_HUB_URL));
  assert.doesNotMatch(err[0]!, /not paired/);
  assert.doesNotMatch(allLogs(out, err), new RegExp(META.hubBaseUrl.replace(/\./g, "\.")));
});

test("paired peer connects using hub.pin when the Hub environment pin is unset", async () => {
  const { runtime, store, conns, err } = setup({ env: A2A_ONLY });
  store.pair();
  store.hubPin = HUB_URL;
  await runtime.start();
  assert.equal(conns.length, 1);
  assert.equal(conns[0]!.cfg.hubBaseUrl, HUB_URL);
  assert.equal(runtime.connected, true);
  assert.equal(err.length, 0);
});

test("a mismatched environment pin rejects even when hub.pin matches persisted pairing", async () => {
  const planted = "https://attacker.example";
  const { runtime, store, conns, err } = setup({ env: { ...A2A_ONLY, [ENV_HUB_URL]: planted } });
  store.pair();
  store.hubPin = HUB_URL;
  await runtime.start();
  assert.equal(conns.length, 0);
  assert.equal(runtime.connected, false);
  assert.equal(err.length, 1);
  assert.match(err[0]!, new RegExp(ENV_HUB_URL));
  assert.doesNotMatch(err.join("\n"), /attacker\.example/);
});

test("pinned SUPERLINK_PEER_HUB_URL differs from persisted hubBaseUrl: refuses, never echoes the persisted URL", async () => {
  const planted = "https://attacker.evil.example";
  const { runtime, store, conns, out, err } = setup({ env: FULL_ENV });
  store.pair({ ...META, hubBaseUrl: planted });
  await runtime.start();
  assert.equal(conns.length, 0);
  assert.equal(runtime.connected, false);
  assert.equal(err.length, 1);
  assert.match(err[0]!, new RegExp(ENV_HUB_URL));
  assert.doesNotMatch(allLogs(out, err), /attacker\.evil\.example/);
});

test("persisted http:// hubBaseUrl without the insecure opt-in: refuses even when pinned", async () => {
  const insecure = "http://hub.insecure.example";
  const { runtime, store, conns, out, err } = setup({ env: { ...A2A_ONLY, [ENV_HUB_URL]: insecure } });
  store.pair({ ...META, hubBaseUrl: insecure });
  await runtime.start();
  assert.equal(conns.length, 0);
  assert.equal(runtime.connected, false);
  assert.equal(err.length, 1);
  assert.match(err[0]!, new RegExp(ENV_ALLOW_INSECURE_HUB));
  assert.match(err[0]!, /https:\/\//);
  assert.doesNotMatch(allLogs(out, err), /hub\.insecure\.example/);
});

test("persisted http:// hubBaseUrl with the insecure opt-in AND a matching pin: connects normally", async () => {
  const insecure = "http://hub.insecure.example";
  const { runtime, store, conns, err } = setup({
    env: { ...A2A_ONLY, [ENV_HUB_URL]: insecure, [ENV_ALLOW_INSECURE_HUB]: "1" },
  });
  store.pair({ ...META, hubBaseUrl: insecure });
  await runtime.start();
  assert.equal(conns.length, 1);
  assert.equal(conns[0]!.starts, 1);
  assert.equal(conns[0]!.cfg.hubBaseUrl, insecure);
  assert.equal(runtime.connected, true);
  assert.equal(err.length, 0);
});

test("a live connection is torn down if the persisted hub changes to an unpinned value", async () => {
  const { runtime, store, conns, timers } = setup();
  store.pair();
  await runtime.start();
  assert.equal(runtime.connected, true);
  store.pair({ ...META, hubBaseUrl: "https://other.example" });
  timers.tick();
  assert.equal(conns[0]!.stops, 1);
  assert.equal(conns.length, 1);
  assert.equal(runtime.connected, false);
});

const REF: AttachmentRef = { mimeType: "text/plain", name: "a.txt", sizeBytes: 3, sha256: "0".repeat(64), data: "YWJj" };

test("ADR-009: attachments staged for (conversationId, turnId) are attached to the dispatched ANSWER and cleared from disk", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "superlink-service-test-"));
  try {
    const store = new FakeStore(configDir);
    store.pair();
    new FileAttachStore(configDir).add("conv-1", "turn-1", REF);

    const { runtime, conns } = setup({
      store: store as unknown as PeerIdentityStore,
      a2aFetch: (async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            result: { task: { status: { state: "TASK_STATE_COMPLETED", message: { parts: [{ text: "the answer" }] } } } },
          }),
          { status: 200 },
        )) as unknown as A2aFetchLike,
    });
    await runtime.start();
    assert.equal(conns.length, 1);

    const inbound: Envelope = {
      version: 1,
      messageId: "q-1",
      type: "QUESTION",
      conversationId: "conv-1",
      turnId: "turn-1",
      timestamp: "2026-11-07T00:00:00Z",
      payload: { text: "hi" },
    };
    let sent: Envelope | null = null;
    const fakeConn = { sendEnvelope: (env: Envelope) => void (sent = env) } as unknown as PeerConnection;
    conns[0]!.cfg.onInbound?.(inbound, fakeConn);

    // Wait for fire-and-forget dispatch.
    for (let i = 0; i < 100 && sent === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assert.ok(sent, "expected the dispatcher to deliver an outbound envelope");
    assert.deepEqual(sent!.payload?.["attachments"], [REF]);
    assert.deepEqual(new FileAttachStore(configDir).list("conv-1", "turn-1"), []);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

test("ADR-009 (inbound): with SUPERLINK_WORKSPACE_ROOT set, an inbound inline attachment is written to disk and pointed to in the forwarded A2A text", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "superlink-service-test-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "superlink-service-workspace-"));
  try {
    const store = new FakeStore(configDir);
    store.pair();

    const fileBytes = new TextEncoder().encode("owner->peer file contents");
    const sha256 = createHash("sha256").update(fileBytes).digest("hex");
    const seenA2aBodies: string[] = [];

    const { runtime, conns } = setup({
      store: store as unknown as PeerIdentityStore,
      env: { ...FULL_ENV, [ENV_WORKSPACE_ROOT]: workspaceRoot },
      a2aFetch: (async (_url: string, init: RequestInit) => {
        seenA2aBodies.push(init.body as string);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            result: { task: { status: { state: "TASK_STATE_COMPLETED", message: { parts: [{ text: "got it" }] } } } },
          }),
          { status: 200 },
        );
      }) as unknown as A2aFetchLike,
    });
    await runtime.start();
    assert.equal(conns.length, 1);

    const inbound: Envelope = {
      version: 1,
      messageId: "q-1",
      type: "QUESTION",
      conversationId: "conv-attach-1",
      timestamp: "2026-11-07T00:00:00Z",
      payload: {
        text: "see attached",
        attachments: [
          {
            mimeType: "text/plain",
            name: "note.txt",
            sizeBytes: fileBytes.length,
            sha256,
            data: Buffer.from(fileBytes).toString("base64"),
          },
        ],
      },
    };
    let sent: Envelope | null = null;
    const fakeConn = { sendEnvelope: (env: Envelope) => void (sent = env) } as unknown as PeerConnection;
    conns[0]!.cfg.onInbound?.(inbound, fakeConn);

    // Wait for fire-and-forget dispatch.
    for (let i = 0; i < 100 && sent === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assert.ok(sent, "expected the dispatcher to deliver an outbound envelope");
    const written = readFileSync(join(workspaceRoot, "attachments", "conv-attach-1", "note.txt"));
    assert.deepEqual(new Uint8Array(written), fileBytes, "the real WorkspaceAttachmentSink must have written the verified bytes to disk");

    assert.equal(seenA2aBodies.length, 1);
    assert.match(seenA2aBodies[0]!, /name=note\.txt/);
    assert.match(seenA2aBodies[0]!, new RegExp(`sha256=${sha256}`));
  } finally {
    rmSync(configDir, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("ADR-009 (inbound): with SUPERLINK_WORKSPACE_ROOT unset, an inbound attachment is rejected fail-closed (no attachmentSink wired) and a failure envelope is sent instead of silence", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "superlink-service-test-"));
  try {
    const store = new FakeStore(configDir);
    store.pair();

    const fileBytes = new TextEncoder().encode("owner->peer file contents");
    const sha256 = createHash("sha256").update(fileBytes).digest("hex");

    const { runtime, conns, err } = setup({ store: store as unknown as PeerIdentityStore });
    await runtime.start();
    assert.equal(conns.length, 1);

    const inbound: Envelope = {
      version: 1,
      messageId: "q-1",
      type: "QUESTION",
      conversationId: "conv-attach-2",
      timestamp: "2026-11-07T00:00:00Z",
      payload: {
        text: "see attached",
        attachments: [
          {
            mimeType: "text/plain",
            name: "note.txt",
            sizeBytes: fileBytes.length,
            sha256,
            data: Buffer.from(fileBytes).toString("base64"),
          },
        ],
      },
    };
    let sent: Envelope | null = null;
    const fakeConn = { sendEnvelope: (env: Envelope) => void (sent = env) } as unknown as PeerConnection;
    conns[0]!.cfg.onInbound?.(inbound, fakeConn);

    // Let fire-and-forget dispatch settle.
    for (let i = 0; i < 20 && sent === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assert.ok(sent, "the Hub/owner must see a failure envelope instead of total silence");
    const failureEnvelope = sent as Envelope;
    assert.equal(failureEnvelope.type, "ANSWER");
    assert.equal(failureEnvelope.conversationId, "conv-attach-2");
    assert.match(
      (failureEnvelope.payload as { text: string }).text,
      /no attachment sink is configured/,
      "the failure envelope must describe why the attachment was rejected",
    );
    assert.ok(
      err.some((l) => /dispatch error/.test(l)),
      "the fail-closed rejection must still surface via the dispatch-error observability hook too",
    );
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

test("ADR-009 (inbound): a by-reference (id-bearing) attachment downloads via the peer-signed HubClient and completes end-to-end", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "superlink-service-test-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "superlink-service-workspace-"));
  try {
    const store = new FakeStore();
    store.pair();

    const fileBytes = new TextEncoder().encode("owner->peer BY-REFERENCE file contents");
    const sha256 = createHash("sha256").update(fileBytes).digest("hex");
    const seenA2aBodies: string[] = [];
    const downloadCalls: DownloadAttachmentAsPeerParams[] = [];

    const fakeHub = {
      downloadAttachmentAsPeer: (params: DownloadAttachmentAsPeerParams) => {
        downloadCalls.push(params);
        return Promise.resolve({ bytes: fileBytes, mimeType: "text/plain", sizeBytes: fileBytes.length });
      },
    } as unknown as HubClient;

    const { runtime, conns } = setup({
      store: store as unknown as PeerIdentityStore,
      env: { ...FULL_ENV, [ENV_WORKSPACE_ROOT]: workspaceRoot },
      makeHub: () => fakeHub,
      a2aFetch: (async (_url: string, init: RequestInit) => {
        seenA2aBodies.push(init.body as string);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            result: { task: { status: { state: "TASK_STATE_COMPLETED", message: { parts: [{ text: "got it" }] } } } },
          }),
          { status: 200 },
        );
      }) as unknown as A2aFetchLike,
    });
    await runtime.start();
    assert.equal(conns.length, 1);

    const inbound: Envelope = {
      version: 1,
      messageId: "q-2",
      type: "QUESTION",
      conversationId: "conv-attach-3",
      timestamp: "2026-11-07T00:00:00Z",
      payload: {
        text: "see the big attached file",
        attachments: [
          {
            id: "att_big_1",
            mimeType: "text/plain",
            name: "big.txt",
            sizeBytes: fileBytes.length,
            sha256,
          },
        ],
      },
    };
    let sent: Envelope | null = null;
    const fakeConn = { sendEnvelope: (env: Envelope) => void (sent = env) } as unknown as PeerConnection;
    conns[0]!.cfg.onInbound?.(inbound, fakeConn);

    for (let i = 0; i < 100 && sent === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assert.ok(sent, "expected the dispatcher to deliver an outbound envelope (the by-reference download must succeed)");
    const written = readFileSync(join(workspaceRoot, "attachments", "conv-attach-3", "big.txt"));
    assert.deepEqual(new Uint8Array(written), fileBytes, "the real WorkspaceAttachmentSink must have written the downloaded, verified bytes to disk");

    assert.equal(seenA2aBodies.length, 1);
    assert.match(seenA2aBodies[0]!, /name=big\.txt/);
    assert.match(seenA2aBodies[0]!, new RegExp(`sha256=${sha256}`));

    assert.equal(downloadCalls.length, 1);
    assert.equal(downloadCalls[0]!.id, "att_big_1");
    assert.equal(downloadCalls[0]!.peerId, META.peerId);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});
