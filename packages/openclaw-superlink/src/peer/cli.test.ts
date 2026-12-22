import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient, type FetchLike } from "../hub-client/client.js";
import { ENV_ALLOW_INSECURE_HUB, ENV_HUB_URL, PeerIdentityStore } from "./identity.js";
import { ed25519FromSeed } from "../crypto/keys.js";
import { fingerprint } from "../crypto/messages.js";
import type { Envelope } from "../protocol/envelope.js";
import type { PeerConnection, PeerConnectionConfig } from "./wss-client.js";
import { ENV_A2A_BASE_URL } from "./a2a-adapter.js";
import { ENV_A2A_BEARER } from "./run-config.js";
import { readLocalPolicy } from "./local-policy.js";
import { holderIsPeer, parseFlags, runCli, shouldStartRunAfterJoin, type CliDeps } from "./cli.js";

function tmpStore(): { store: PeerIdentityStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "superlink-cli-"));
  return { store: new PeerIdentityStore(dir), dir };
}

function deps(store: PeerIdentityStore, over: Partial<CliDeps> = {}): { d: CliDeps; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const d: CliDeps = {
    store,
    makeHub: (baseUrl) => new HubClient({ baseUrl, fetch: (async () => new Response("{}")) as FetchLike }),
    confirm: () => false,
    display: () => {},
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...over,
  };
  return { d, out, err };
}

test("parseFlags handles --k v, --k=v and trailing valueless flags", () => {
  assert.deepEqual(parseFlags(["--token", "abc", "--hub=https://h", "--verbose"]), {
    token: "abc",
    hub: "https://h",
    verbose: "",
  });
});

test("status prints public pairing metadata and no secrets", () => {
  const { store, dir } = tmpStore();
  try {
    store.saveMetadata({
      hubBaseUrl: "https://hub",
      peerId: "peer-1",
      pairingId: "pair-1",
      ownerAFingerprint: "FP",
      state: "active",
    });
    const { d, out } = deps(store);
    const code = runCli(["status"], d);
    void code;
    const joined = out.join("\n");
    assert.match(joined, /peerId=peer-1/);
    assert.match(joined, /pairingId=pair-1/);
    assert.match(joined, /state=active/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status on an unpaired peer reports 'not paired'", async () => {
  const { store, dir } = tmpStore();
  try {
    const { d, out } = deps(store);
    await runCli(["status"], d);
    assert.deepEqual(out, ["not paired"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("leave clears persisted identity", async () => {
  const { store, dir } = tmpStore();
  try {
    store.saveMetadata({
      hubBaseUrl: "h",
      peerId: "p",
      pairingId: "pr",
      ownerAFingerprint: "FP",
    });
    const { d, out } = deps(store);
    const code = await runCli(["leave"], d);
    assert.equal(code, 0);
    assert.equal(store.loadMetadata(), null);
    assert.match(out.join("\n"), /cleared/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unknown command prints usage and returns a non-zero code", async () => {
  const { store, dir } = tmpStore();
  try {
    const { d, err } = deps(store);
    const code = await runCli(["frobnicate"], d);
    assert.equal(code, 2);
    assert.match(err.join("\n"), /usage/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("join without confirmation aborts and does not persist", async () => {
  const { store, dir } = tmpStore();
  try {
    const seen: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      seen.push(url);
      void init;
      return new Response(
        JSON.stringify({
          pairingId: "p",
          peerId: "peer",
          ownerAFingerprint: "FP",
          peerBFingerprint: "will-not-match",
          verificationNonce: "n",
          sas: "S",
          inviteId: "i",
          pairingExpiresAt: "2026-10-23T00:00:00Z",
          verificationNonceHash: "ab",
          state: "pending_b_approval",
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    };
    const { d } = deps(store, { makeHub: (b) => new HubClient({ baseUrl: b, fetch }), confirm: () => false });
    const code = await runCli(["join", "--token", "t", "--hub", "https://hub"], d);
    assert.equal(code, 1);
    assert.equal(store.hasKey(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("join <KODE> redeems the bundled invite and saves its Hub pin after approval", async () => {
  const { store, dir } = tmpStore();
  try {
    const pair = ed25519FromSeed(new Uint8Array(32).fill(4));
    store.saveKeyPair(pair);
    const hubUrl = "https://hub.example";
    const code = `sl1.${Buffer.from(JSON.stringify({ v: 1, hub: hubUrl, token: "invite-secret" })).toString("base64url")}`;
    const seen: { hub?: string; token?: string } = {};
    const fakeHub = {
      redeem: async (req: { token: string }) => {
        seen.token = req.token;
        return {
          pairingId: "pair-1",
          peerId: "peer-1",
          ownerAFingerprint: "FP-A",
          peerBFingerprint: fingerprint(pair.publicKey),
          verificationNonce: "nonce",
          sas: "123456",
          inviteId: "invite-1",
          pairingExpiresAt: "2030-01-01T00:00:00Z",
          verificationNonceHash: "ab".repeat(32),
          state: "pending_b_approval" as const,
        };
      },
      approveLocal: async () => ({}),
    };
    const { d, out } = deps(store, {
      makeHub: (url) => { seen.hub = url; return fakeHub as unknown as HubClient; },
      confirm: () => true,
    });
    assert.equal(await runCli(["join", code], d), 0);
    assert.equal(seen.hub, hubUrl);
    assert.equal(seen.token, "invite-secret");
    assert.equal(store.loadHubPin(), hubUrl);
    assert.equal(out.join("\n").includes("invite-secret"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("join <KODE> with autoLink links the OpenClaw on this machine, with no env or compose edits", async () => {
  const { store, dir } = tmpStore();
  try {
    const pair = ed25519FromSeed(new Uint8Array(32).fill(4));
    store.saveKeyPair(pair);
    const code = `sl1.${Buffer.from(JSON.stringify({ v: 1, hub: "https://hub.example", token: "invite-secret" })).toString("base64url")}`;
    const fakeHub = {
      redeem: async () => ({
        pairingId: "pair-1", peerId: "peer-1", ownerAFingerprint: "FP-A", peerBFingerprint: fingerprint(pair.publicKey),
        verificationNonce: "nonce", sas: "123456", inviteId: "invite-1", pairingExpiresAt: "2030-01-01T00:00:00Z",
        verificationNonceHash: "ab".repeat(32), state: "pending_b_approval" as const,
      }),
      approveLocal: async () => ({}),
    };
    const env: Record<string, string | undefined> = {};
    const ran: string[] = [];
    const { d, out } = deps(store, {
      makeHub: () => fakeHub as unknown as HubClient,
      confirm: () => true,
      env,
      autoLink: {
        probe: async (u) => u === "http://127.0.0.1:18789",
        exec: async (f, a) => { ran.push([f, ...a].join(" ")); return { code: 0, out: "" }; },
        newToken: () => "z".repeat(64),
      },
    });
    assert.equal(await runCli(["join", code], d), 0);
    assert.equal(env[ENV_A2A_BASE_URL], "http://127.0.0.1:18789");
    assert.equal(env[ENV_A2A_BEARER], "z".repeat(64));
    assert.equal(ran.length, 3);
    const text = out.join("\n");
    assert.match(text, /local agent: http:\/\/127\.0\.0\.1:18789/);
    assert.equal(text.includes("z".repeat(64)), false);
    assert.equal(text.includes("invite-secret"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("link on an already paired peer finds the agent, saves the settings, and fails clearly when none is there", async () => {
  const { store, dir } = tmpStore();
  try {
    const env: Record<string, string | undefined> = {};
    const found = deps(store, { env, autoLink: { probe: async (u) => u === "http://127.0.0.1:9900" } });
    env["A2A_BEARER_TOKEN"] = "hermes-secret";
    assert.equal(await runCli(["link"], found.d), 0);
    assert.match(found.out.join("\n"), /local agent: http:\/\/127\.0\.0\.1:9900/);
    assert.equal(found.out.join("\n").includes("hermes-secret"), false);

    const { store: s2, dir: d2 } = tmpStore();
    try {
      const none = deps(s2, { env: {}, autoLink: { probe: async () => false } });
      assert.equal(await runCli(["link"], none.d), 1);
      assert.match(none.err.join("\n"), /link failed: no AI agent answered/);
    } finally {
      rmSync(d2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("join <KODE> rejects an insecure Hub URL without explicit dev opt-in", async () => {
  const { store, dir } = tmpStore();
  try {
    const code = `sl1.${Buffer.from(JSON.stringify({ v: 1, hub: "http://hub.example", token: "invite" })).toString("base64url")}`;
    let contacted = false;
    const { d, err } = deps(store, {
      makeHub: () => { contacted = true; return {} as HubClient; },
      env: {},
    });
    assert.equal(await runCli(["join", code], d), 2);
    assert.equal(contacted, false);
    assert.equal(store.loadHubPin(), undefined);
    assert.match(err.join("\n"), /https:\/\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("join <KODE> refuses a Hub that conflicts with the environment or local pin", async () => {
  const { store, dir } = tmpStore();
  try {
    const pinnedHub = "https://pinned.example";
    store.saveHubPin(pinnedHub);
    const code = `sl1.${Buffer.from(JSON.stringify({ v: 1, hub: "https://other.example", token: "invite" })).toString("base64url")}`;
    let contacted = false;
    const { d, err } = deps(store, {
      makeHub: () => { contacted = true; return {} as HubClient; },
      env: { [ENV_HUB_URL]: "https://environment-pin.example" },
    });
    assert.equal(await runCli(["join", code], d), 2);
    assert.equal(contacted, false);
    assert.equal(store.loadHubPin(), pinnedHub);
    assert.match(err.join("\n"), /local pin/);
    assert.doesNotMatch(err.join("\n"), /pinned\.example|other\.example/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const HUB_URL = "https://hub.example";
// Runtime connections require this operator-pinned Hub URL.
const HUB_PIN = { [ENV_HUB_URL]: HUB_URL };

function pairedStore(store: PeerIdentityStore, hubBaseUrl: string = HUB_URL): void {
  // Preserve production persistence order for Windows ACL handling.
  store.saveKeyPair(ed25519FromSeed(new Uint8Array(32).fill(7)));
  store.saveMetadata({
    hubBaseUrl,
    peerId: "peer-1",
    pairingId: "pair-1",
    ownerAFingerprint: "FP",
    state: "active",
  });
}

interface FakeConnection {
  conn: PeerConnection;
  calls: string[];
  configs: PeerConnectionConfig[];
  sent: Envelope[];
}

function makeFakeConnection(): { makeConnection: (cfg: PeerConnectionConfig) => PeerConnection } & FakeConnection {
  const calls: string[] = [];
  const configs: PeerConnectionConfig[] = [];
  const sent: Envelope[] = [];
  let built: PeerConnection;
  const makeConnection = (cfg: PeerConnectionConfig): PeerConnection => {
    configs.push(cfg);
    built = {
      start(): void {
        calls.push("start");
      },
      stop(): void {
        calls.push("stop");
      },
      sendEnvelope(env: Envelope): void {
        sent.push(env);
      },
    } as unknown as PeerConnection;
    return built;
  };
  return { makeConnection, calls, configs, sent, get conn(): PeerConnection {
    return built;
  } };
}

function questionEnvelope(): Envelope {
  return {
    version: 1,
    messageId: "msg-q-1",
    type: "QUESTION",
    conversationId: "conv-1",
    timestamp: "2026-11-06T00:00:00Z",
    payload: { text: "what is the answer?" },
  };
}

test("join starts a background run only outside a supervisor", () => {
  assert.equal(shouldStartRunAfterJoin("join", 0, {}), true);
  assert.equal(shouldStartRunAfterJoin("join", 1, {}), false);
  assert.equal(shouldStartRunAfterJoin("run", 0, {}), false);
  assert.equal(shouldStartRunAfterJoin("join", 0, { SUPERLINK_SUPERVISED: "1" }), false);
  assert.equal(shouldStartRunAfterJoin("join", 0, { SUPERLINK_NO_AUTORUN: "1" }), false);
});

test("run before join: errors 'not paired' and returns 1", async () => {
  const { store, dir } = tmpStore();
  try {
    const { d, err } = deps(store);
    const code = await runCli(["run"], d);
    assert.equal(code, 1);
    assert.match(err.join("\n"), /not paired/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run without --a2a-url and no env override: returns 2 and names the env var", async () => {
  const { store, dir } = tmpStore();
  try {
    pairedStore(store);
    const { d, err } = deps(store, { env: {} });
    const code = await runCli(["run"], d);
    assert.equal(code, 2);
    assert.match(err.join("\n"), new RegExp(ENV_A2A_BASE_URL));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run with --a2a-url but no bearer env: returns 2, names the bearer env var, and never suggests a flag", async () => {
  const { store, dir } = tmpStore();
  try {
    pairedStore(store);
    const { d, err } = deps(store, { env: {} });
    const code = await runCli(["run", "--a2a-url", "http://127.0.0.1:4000"], d);
    assert.equal(code, 2);
    const joined = err.join("\n");
    assert.match(joined, new RegExp(ENV_A2A_BEARER));
    assert.doesNotMatch(joined, /--bearer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a second run does not open another connection while the first is alive", async () => {
  const { store, dir } = tmpStore();
  try {
    pairedStore(store);
    const firstConn = makeFakeConnection();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const card = async () => new Response(JSON.stringify({ name: "Hermes" }), { status: 200, headers: { "content-type": "application/json" } });
    const { d } = deps(store, {
      makeConnection: firstConn.makeConnection,
      waitForShutdown: () => gate,
      reportFetch: card,
      env: { [ENV_A2A_BEARER]: "secret-token", ...HUB_PIN, SUPERLINK_AUTOSTART: "0" },
    });
    const first = runCli(["run", "--a2a-url", "http://127.0.0.1:4000"], d);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const secondConn = makeFakeConnection();
    const { d: d2, out } = deps(store, {
      makeConnection: secondConn.makeConnection,
      waitForShutdown: () => Promise.resolve(),
      reportFetch: card,
      env: { [ENV_A2A_BEARER]: "secret-token", ...HUB_PIN, SUPERLINK_AUTOSTART: "0" },
    });
    const code = await runCli(["run", "--a2a-url", "http://127.0.0.1:4000"], d2);
    assert.equal(code, 0);
    assert.match(out.join("\n"), /already running/);
    assert.deepEqual(secondConn.calls, []);
    release();
    assert.equal(await first, 0);
    assert.deepEqual(firstConn.calls, ["start", "stop"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("holderIsPeer: a reused process number that belongs to something else is not a running peer", () => {
  assert.equal(holderIsPeer("/package/admin/s6/command/s6-ipcserverd\0-1\0--", "/opt/x/superlink/dist/peer/cli.js"), false);
  assert.equal(holderIsPeer("node\0node_modules/@openclaw/superlink/dist/peer/cli.js\0run", undefined), true);
  assert.equal(holderIsPeer("node\0/srv/custom/entry.js\0run", "/srv/custom/entry.js"), true);
  assert.equal(holderIsPeer("", undefined), false);
});

test("run: a pid file left by a container restart (its number reused by another process) does not block the peer", { skip: process.platform !== "linux" }, async () => {
  const { store, dir } = tmpStore();
  try {
    pairedStore(store);
    // Process 1 always exists and is never a SuperLink peer, which is what the supervisor's number looks like after a restart.
    writeFileSync(join(store.configDir, "peer.run.pid"), "1", { mode: 0o600 });
    const fake = makeFakeConnection();
    const { d, out } = deps(store, {
      makeConnection: fake.makeConnection,
      waitForShutdown: () => Promise.resolve(),
      reportFetch: async () => new Response(JSON.stringify({ name: "Hermes" }), { status: 200, headers: { "content-type": "application/json" } }),
      env: { [ENV_A2A_BEARER]: "secret-token", ...HUB_PIN, SUPERLINK_AUTOSTART: "0" },
    });
    assert.equal(await runCli(["run", "--a2a-url", "http://127.0.0.1:4000"], d), 0);
    assert.doesNotMatch(out.join("\n"), /already running/);
    assert.deepEqual(fake.calls, ["start", "stop"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run: full wiring success path starts and stops the injected connection with the correct config", async () => {
  const { store, dir } = tmpStore();
  try {
    pairedStore(store);
    const fake = makeFakeConnection();
    const { d } = deps(store, {
      makeConnection: fake.makeConnection,
      waitForShutdown: () => Promise.resolve(),
      env: { [ENV_A2A_BEARER]: "secret-token", ...HUB_PIN },
    });
    const code = await runCli(
      ["run", "--a2a-url", "http://127.0.0.1:4000", "--heartbeat-ms", "5000"],
      d,
    );
    assert.equal(code, 0);
    assert.deepEqual(fake.calls, ["start", "stop"]);
    assert.equal(fake.configs.length, 1);
    const cfg = fake.configs[0]!;
    assert.equal(cfg.hubBaseUrl, HUB_URL);
    assert.equal(cfg.peerId, "peer-1");
    assert.equal(cfg.heartbeatIntervalMs, 5000);
    assert.deepEqual(cfg.backoff, { baseDelayMs: 500, maxDelayMs: 30_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run: wires onConnected/onInvalidInbound to deps.out/deps.err", async () => {
  const { store, dir } = tmpStore();
  try {
    pairedStore(store);
    const fake = makeFakeConnection();
    const { d, out, err } = deps(store, {
      makeConnection: fake.makeConnection,
      waitForShutdown: () => Promise.resolve(),
      env: { [ENV_A2A_BEARER]: "secret-token", ...HUB_PIN },
    });

    const code = await runCli(["run", "--a2a-url", "http://127.0.0.1:4000"], d);
    assert.equal(code, 0);

    const cfg = fake.configs[0]!;
    assert.equal(typeof cfg.onConnected, "function");
    assert.equal(typeof cfg.onInvalidInbound, "function");

    cfg.onConnected?.(fake.conn);
    assert.ok(out.includes("connected"));

    cfg.onInvalidInbound?.("bad signature");
    assert.ok(err.includes("invalid inbound: bad signature"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run: conn.stop() still runs and the original rejection propagates when waitForShutdown rejects", async () => {
  const { store, dir } = tmpStore();
  try {
    pairedStore(store);
    const fake = makeFakeConnection();
    const boom = new Error("shutdown wait failed");
    const { d, out } = deps(store, {
      makeConnection: fake.makeConnection,
      waitForShutdown: () => Promise.reject(boom),
      env: { [ENV_A2A_BEARER]: "secret-token", ...HUB_PIN },
    });

    await assert.rejects(
      runCli(["run", "--a2a-url", "http://127.0.0.1:4000"], d),
      (e: unknown) => e === boom,
    );
    assert.deepEqual(fake.calls, ["start", "stop"]);
    assert.ok(!out.includes("stopped"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run: an invalid --heartbeat-ms value warns via deps.err and still uses the default", async () => {
  const { store, dir } = tmpStore();
  try {
    pairedStore(store);
    const fake = makeFakeConnection();
    const { d, err } = deps(store, {
      makeConnection: fake.makeConnection,
      waitForShutdown: () => Promise.resolve(),
      env: { [ENV_A2A_BEARER]: "secret-token", ...HUB_PIN },
    });

    const code = await runCli(
      ["run", "--a2a-url", "http://127.0.0.1:4000", "--heartbeat-ms", "not-a-number"],
      d,
    );
    assert.equal(code, 0);
    assert.match(err.join("\n"), /ignoring invalid --heartbeat-ms value "not-a-number"/);
    const cfg = fake.configs[0]!;
    assert.equal(cfg.heartbeatIntervalMs, 30_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run: end-to-end dispatch — a captured onInbound QUESTION flows through the real A2A adapter to a sent ANSWER", async () => {
  const { store, dir } = tmpStore();
  try {
    pairedStore(store);
    const fake = makeFakeConnection();
    const fetchCalls: string[] = [];
    const a2aFetch = async (input: string): Promise<Response> => {
      fetchCalls.push(input);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "rpc-1",
          result: {
            task: {
              contextId: "c1",
              status: { state: "TASK_STATE_COMPLETED" },
              artifacts: [{ parts: [{ text: "the answer" }] }],
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const { d } = deps(store, {
      makeConnection: fake.makeConnection,
      waitForShutdown: () => Promise.resolve(),
      a2aFetch,
      env: { [ENV_A2A_BEARER]: "secret-token", ...HUB_PIN },
    });

    const code = await runCli(["run", "--a2a-url", "http://127.0.0.1:4000"], d);
    assert.equal(code, 0);

    const cfg = fake.configs[0]!;
    assert.equal(typeof cfg.onInbound, "function");
    cfg.onInbound?.(questionEnvelope(), fake.conn);
    await flush();

    assert.equal(fetchCalls.length, 1);
    assert.equal(fake.sent.length, 1);
    const answer = fake.sent[0]!;
    assert.equal(answer.type, "ANSWER");
    assert.equal(answer.conversationId, "conv-1");
    assert.equal(answer.payload?.["text"], "the answer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("join with an http:// --hub is rejected with exit 2 unless the insecure opt-in is set", async () => {
  const { store, dir } = tmpStore();
  try {
    const hubs: string[] = [];
    const { d, err } = deps(store, {
      env: {},
      makeHub: (b) => {
        hubs.push(b);
        return new HubClient({ baseUrl: b, fetch: (async () => new Response("{}")) as FetchLike });
      },
    });
    const code = await runCli(["join", "--token", "T", "--hub", "http://evil"], d);
    assert.equal(code, 2);
    assert.match(err.join("\n"), new RegExp(ENV_ALLOW_INSECURE_HUB));
    assert.equal(hubs.length, 0, "joinPairing never reached");
    assert.equal(store.hasKey(), false);

    const opt = deps(store, {
      env: { [ENV_ALLOW_INSECURE_HUB]: "1" },
      makeHub: (b) => {
        hubs.push(b);
        return new HubClient({ baseUrl: b, fetch: (async () => new Response("{}")) as FetchLike });
      },
    });
    const code2 = await runCli(["join", "--token", "T", "--hub", "http://evil"], opt.d);
    assert.equal(hubs.length, 1);
    assert.equal(hubs[0], "http://evil");
    assert.notEqual(code2, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const A2A_ONLY = { [ENV_A2A_BASE_URL]: "http://127.0.0.1:4000", [ENV_A2A_BEARER]: "secret-token" };

test("run: persisted http:// hubBaseUrl without the insecure opt-in refuses to connect and never echoes the URL", async () => {
  const { store, dir } = tmpStore();
  try {
    const insecure = "http://hub.insecure.example";
    pairedStore(store, insecure);
    const fake = makeFakeConnection();
    const { d, out, err } = deps(store, {
      makeConnection: fake.makeConnection,
      waitForShutdown: () => Promise.resolve(),
      env: { ...A2A_ONLY, [ENV_HUB_URL]: insecure },
    });

    const code = await runCli(["run", "--a2a-url", "http://127.0.0.1:4000"], d);
    assert.notEqual(code, 0);
    assert.equal(fake.configs.length, 0, "no connection is constructed");
    assert.match(err.join("\n"), new RegExp(ENV_ALLOW_INSECURE_HUB));
    assert.match(err.join("\n"), /https:\/\//);
    assert.doesNotMatch([...out, ...err].join("\n"), /hub\.insecure\.example/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run: SUPERLINK_PEER_HUB_URL unset refuses to connect and never echoes the persisted URL (fail-closed)", async () => {
  const { store, dir } = tmpStore();
  try {
    pairedStore(store);
    const fake = makeFakeConnection();
    const { d, out, err } = deps(store, {
      makeConnection: fake.makeConnection,
      waitForShutdown: () => Promise.resolve(),
      env: { ...A2A_ONLY },
    });

    const code = await runCli(["run", "--a2a-url", "http://127.0.0.1:4000"], d);
    assert.notEqual(code, 0);
    assert.equal(fake.configs.length, 0, "no connection is constructed");
    assert.match(err.join("\n"), new RegExp(ENV_HUB_URL));
    assert.doesNotMatch([...out, ...err].join("\n"), new RegExp(HUB_URL.replace(/\./g, "\\.")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run: SUPERLINK_PEER_HUB_URL mismatched against the persisted hubBaseUrl refuses to connect and never echoes it", async () => {
  const { store, dir } = tmpStore();
  try {
    const planted = "https://attacker.evil.example";
    pairedStore(store, planted);
    const fake = makeFakeConnection();
    const { d, out, err } = deps(store, {
      makeConnection: fake.makeConnection,
      waitForShutdown: () => Promise.resolve(),
      env: { ...A2A_ONLY, ...HUB_PIN },
    });

    const code = await runCli(["run", "--a2a-url", "http://127.0.0.1:4000"], d);
    assert.notEqual(code, 0);
    assert.equal(fake.configs.length, 0, "no connection is constructed");
    assert.match(err.join("\n"), new RegExp(ENV_HUB_URL));
    assert.doesNotMatch([...out, ...err].join("\n"), /attacker\.evil\.example/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manage on|off|status changes the machine's own policy and is audited", async () => {
  const { store, dir } = tmpStore();
  try {
    const t = deps(store, { env: {} });
    assert.equal(await runCli(["manage", "status"], t.d), 0);
    assert.match(t.out.join("\n"), /remote management: off \(not decided yet\)/);
    assert.equal(await runCli(["manage", "on"], t.d), 0);
    assert.equal(readLocalPolicy(store.configDir).skillWrite, true);
    assert.equal(await runCli(["manage", "off"], t.d), 0);
    assert.equal(readLocalPolicy(store.configDir).skillWrite, false);
    assert.equal(readLocalPolicy(store.configDir).agentAdmin, false);
    assert.equal(await runCli(["manage", "on", "--agents"], t.d), 0);
    assert.equal(readLocalPolicy(store.configDir).agentAdmin, true);
    assert.equal(await runCli(["manage", "maybe"], t.d), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("link asks the owner once whether the dashboard may manage this machine; no answer leaves it off", async () => {
  const { store, dir } = tmpStore();
  try {
    const asked: string[] = [];
    const env: Record<string, string | undefined> = {};
    const silent = deps(store, { env, autoLink: { probe: async (u) => u === "http://127.0.0.1:9900" } });
    env["A2A_BEARER_TOKEN"] = "hermes-secret";
    assert.equal(await runCli(["link"], silent.d), 0); // askYesNo absent: nobody to ask
    assert.equal(readLocalPolicy(store.configDir).skillWrite, undefined);
    assert.match(silent.out.join("\n"), /remote management of this machine is off/);

    const yes = deps(store, { env, autoLink: { probe: async (u) => u === "http://127.0.0.1:9900" }, askYesNo: async (q) => { asked.push(q); return true; } });
    assert.equal(await runCli(["link"], yes.d), 0);
    assert.equal(readLocalPolicy(store.configDir).skillWrite, true);
    assert.equal(asked.length, 1);

    assert.equal(await runCli(["link"], yes.d), 0); // decided already: not asked again
    assert.equal(asked.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("answering no is remembered as off", async () => {
  const { store, dir } = tmpStore();
  try {
    const env: Record<string, string | undefined> = { A2A_BEARER_TOKEN: "hermes-secret" };
    const no = deps(store, { env, autoLink: { probe: async (u) => u === "http://127.0.0.1:9900" }, askYesNo: async () => false });
    assert.equal(await runCli(["link"], no.d), 0);
    assert.equal(readLocalPolicy(store.configDir).skillWrite, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
