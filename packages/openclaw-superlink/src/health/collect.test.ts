import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient } from "../hub-client/client.js";
import { channelIssues, hermesIssues, HealthCollector, HealthReporter, modelIssues, parseJsonOutput, safeText, type RunCli } from "./collect.js";

// Shapes copied from `openclaw channels status --json` / `models status --json`; every value is made up.
const channelsDown = {
  channelLabels: { whatsapp: "WhatsApp" },
  eventLoop: { degraded: false },
  channels: { whatsapp: { configured: true, linked: true, running: false, connected: false, lastError: "Another process owns this WhatsApp connection (file_lock_timeout)" } },
  channelAccounts: { whatsapp: [{ accountId: "default", enabled: true, configured: true, linked: true, running: false, connected: false, lastError: "Another process owns this WhatsApp connection (file_lock_timeout)" }] },
  statusIssues: [{ channel: "whatsapp", accountId: "default", kind: "runtime", message: "Channel is enabled and configured, but it is not running", fix: "restart" }],
};

const channelsFine = {
  channelLabels: { whatsapp: "WhatsApp" },
  channels: { whatsapp: { configured: true, linked: true, running: true, connected: true } },
  channelAccounts: { whatsapp: [{ accountId: "default", enabled: true, configured: true, linked: true, running: true, connected: true }] },
  statusIssues: [],
};

const models = (providers: unknown[], missing: unknown[] = []) => ({
  auth: { missingProvidersInUse: missing, oauth: { warnAfterMs: 86_400_000, providers } },
});

test("a configured channel that is not connected is an error, with no duplicate from statusIssues", () => {
  const out = channelIssues(channelsDown)!;
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], {
    key: "channel:whatsapp:default",
    kind: "channel",
    severity: "error",
    subject: "WhatsApp",
    code: "disconnected",
    message: "WhatsApp is disconnected: Another process owns this WhatsApp connection (file_lock_timeout)",
  });
  assert.deepEqual(channelIssues(channelsFine), []);
});

test("an unlinked channel asks for a new login; disabled and unconfigured ones are ignored", () => {
  const j = {
    channels: { telegram: {}, signal: {} },
    channelAccounts: {
      telegram: [{ accountId: "bot2", enabled: true, configured: true, linked: false, running: false }],
      signal: [{ accountId: "default", enabled: false, configured: true, running: false }],
    },
  };
  const out = channelIssues(j)!;
  assert.equal(out.length, 1);
  assert.equal(out[0]!.code, "not-linked");
  assert.equal(out[0]!.key, "channel:telegram:bot2");
  assert.match(out[0]!.message, /Log in to it again/);
});

test("statusIssues OpenClaw found on its own are passed on as warnings, and a degraded event loop is flagged", () => {
  const out = channelIssues({ channels: { whatsapp: {} }, eventLoop: { degraded: true }, statusIssues: [{ channel: "slack", accountId: "ws", message: "token missing scope" }] })!;
  assert.deepEqual(out.map((i) => [i.key, i.severity]), [["channel:slack:ws:status", "warn"], ["service:event-loop", "warn"]]);
});

test("an unexpected JSON shape is 'unknown', never 'healthy'", () => {
  assert.equal(channelIssues({ nothing: 1 }), undefined);
  assert.equal(channelIssues("x"), undefined);
  assert.equal(modelIssues({ nothing: 1 }), undefined);
});

test("expired and expiring model logins; labels and account names never appear", () => {
  const out = modelIssues(
    models([
      { provider: "openai", status: "expired", remainingMs: -419_752_240, profiles: [{ label: "boss@example.com", profileId: "openai:boss@example.com" }] },
      { provider: "xai", status: "expiring", remainingMs: 18_399_763, profiles: [{ label: "boss@example.com" }] },
      { provider: "anthropic", status: "ok", remainingMs: 9_999_999_999 },
    ]),
  )!;
  assert.deepEqual(out.map((i) => [i.key, i.severity, i.code]), [["auth:openai", "error", "expired"], ["auth:xai", "warn", "expiring"]]);
  assert.match(out[1]!.message, /5 hours/);
  assert.equal(JSON.stringify(out).includes("example.com"), false);
});

test("a provider in use without any login is an error, once", () => {
  const out = modelIssues(models([{ provider: "openai", status: "expired" }], ["openai", "groq"]))!;
  assert.deepEqual(out.map((i) => [i.key, i.code]), [["auth:openai", "expired"], ["auth:groq", "missing"]]);
});

test("hermes: only a clearly stopped gateway is reported", () => {
  assert.deepEqual(hermesIssues("Gateway: ✓ running\nPlatforms: x"), []);
  assert.equal(hermesIssues("  Gateway:   ✗ stopped")![0]!.code, "stopped");
  assert.equal(hermesIssues("nothing about it"), undefined);
  assert.equal(hermesIssues("Gateway: ???"), undefined);
});

test("safeText masks phone numbers and e-mail addresses and strips control characters", () => {
  assert.equal(safeText("login of +62 878-9111-8222 or a@b.co failed\u001b[31m\nnow", 100), "login of <number> or <email> failed now");
  assert.equal(safeText("x".repeat(50), 10).length, 10);
});

test("parseJsonOutput skips warnings before the JSON", () => {
  assert.deepEqual(parseJsonOutput("[plugins] trust warning\n{\"a\":1}\n"), { a: 1 });
  assert.equal(parseJsonOutput("no json"), undefined);
});

// The collector only runs when `openclaw` is on PATH; point PATH at a directory holding a stand-in file.
function collector(run: RunCli, confirmations = 1): HealthCollector {
  return new HealthCollector({ runtime: "openclaw", run, confirmations, env: fakePath() });
}
function fakePath(): { PATH: string; PATHEXT?: string } {
  const dir = mkdtempSync(join(tmpdir(), "slhealth-"));
  const file = join(dir, process.platform === "win32" ? "openclaw.exe" : "openclaw");
  writeFileSync(file, "");
  chmodSync(file, 0o755);
  return { PATH: dir };
}

const ok = (j: unknown) => ({ code: 0, out: `[plugins] noise\n${JSON.stringify(j)}` });

test("collector merges both checks and drops a problem that went away", async () => {
  let channels: unknown = channelsDown;
  const run: RunCli = async (_c, args) => (args.includes("channels") ? ok(channels) : ok(models([{ provider: "openai", status: "expired" }])));
  const c = collector(run);
  assert.deepEqual((await c.collect())!.map((i) => i.key), ["channel:whatsapp:default", "auth:openai"]);
  channels = channelsFine;
  assert.deepEqual((await c.collect())!.map((i) => i.key), ["auth:openai"]);
});

test("collector: a failing check keeps its last answer; all checks failing sends nothing", async () => {
  let failChannels = false;
  let failModels = false;
  const run: RunCli = async (_c, args) => {
    if (args.includes("channels")) return failChannels ? { code: 1, out: "" } : ok(channelsDown);
    return failModels ? { code: 0, out: "garbage" } : ok(models([]));
  };
  const c = collector(run);
  assert.equal((await c.collect())!.length, 1);
  failChannels = true;
  assert.equal((await c.collect())!.length, 1, "the channel problem must not vanish because the check failed");
  failModels = true;
  assert.equal(await c.collect(), undefined, "with every check failing nothing is reported");
});

test("collector waits for two checks in a row before reporting a problem", async () => {
  const c = collector(async (_c, args) => (args.includes("channels") ? ok(channelsDown) : ok(models([]))), 2);
  assert.deepEqual(await c.collect(), []);
  assert.equal((await c.collect())!.length, 1);
});

test("collector does nothing when the runtime's program is not installed or unsupported", async () => {
  let ran = false;
  const run: RunCli = async () => ((ran = true), ok({}));
  assert.equal(await new HealthCollector({ runtime: "openclaw", run, env: { PATH: "" } }).collect(), undefined);
  assert.equal(ran, false);
  assert.equal(new HealthCollector({ runtime: "claude" }).supported, false);
  assert.equal(new HealthCollector({ runtime: "hermes" }).supported, true);
});

test("reporter sends on change and on heartbeat only", async () => {
  let now = 0;
  const sent: number[] = [];
  let issues: { key: string; kind: "channel"; severity: "error"; subject: string; code: string; message: string }[] = [];
  const r = new HealthReporter({
    collector: { collect: async () => issues },
    send: async (i) => void sent.push(i.length),
    now: () => now,
    heartbeatMs: 1000,
  });
  await r.reportOnce();
  assert.deepEqual(sent, [0], "an empty snapshot is sent once so old issues resolve");
  now = 500;
  await r.reportOnce();
  assert.deepEqual(sent, [0]);
  issues = [{ key: "k", kind: "channel", severity: "error", subject: "s", code: "c", message: "m" }];
  await r.reportOnce();
  assert.deepEqual(sent, [0, 1]);
  now = 2000;
  await r.reportOnce();
  assert.deepEqual(sent, [0, 1, 1], "unchanged snapshot is repeated after the heartbeat");
});

test("reporter survives a collector that cannot decide and a Hub that fails", async () => {
  const logs: string[] = [];
  const none = new HealthReporter({ collector: { collect: async () => undefined }, send: async () => assert.fail("must not send"), log: (l) => logs.push(l) });
  await none.reportOnce();
  const bad = new HealthReporter({ collector: { collect: async () => [] }, send: async () => { throw new Error("hub down"); }, log: (l) => logs.push(l) });
  await bad.reportOnce();
  assert.deepEqual(logs, ["health report skipped: hub down"]);
});

test("the peer report is signed over the exact body and the owner report uses the bearer", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ count: 1 }), { status: 200 });
  }) as unknown as typeof fetch;
  const hub = new HubClient({ baseUrl: "https://hub.example", bearer: "tok", fetch: fetchImpl });
  const issue = { key: "auth:openai", kind: "auth", severity: "error", subject: "openai login", code: "expired", message: "m" } as const;
  assert.deepEqual(await hub.reportPeerHealth({ peerId: "peer_1", privateKey, issues: [issue], now: () => 5000 }), { count: 1 });
  assert.equal(calls[0]!.url, "https://hub.example/v1/peer/health");
  const h = calls[0]!.init.headers as Record<string, string>;
  assert.equal(h["Authorization"], undefined, "a peer never sends the owner bearer");
  assert.ok(Object.keys(h).some((k) => k.toLowerCase().includes("signature")));
  assert.equal(calls[0]!.init.body, JSON.stringify({ issues: [issue] }));
  await hub.reportOwnerHealth([issue]);
  assert.equal(calls[1]!.url, "https://hub.example/v1/health");
  assert.equal((calls[1]!.init.headers as Record<string, string>)["Authorization"], "Bearer tok");
});
