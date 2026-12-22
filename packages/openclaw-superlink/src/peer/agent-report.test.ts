import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { agentsFromCard, PeerAgentReporter } from "./agent-report.js";

test("agentsFromCard makes an id-safe agent from the card name", () => {
  assert.deepEqual(agentsFromCard({ name: "hermes-b7cf", description: " umum " }), [
    { id: "hermes-b7cf", name: "hermes-b7cf", description: "umum" },
  ]);
  assert.equal(agentsFromCard({ name: "Asisten Nadia" })[0]?.id, "Asisten-Nadia");
  assert.deepEqual(agentsFromCard({}), []);
  assert.deepEqual(agentsFromCard(null), []);
  assert.deepEqual(agentsFromCard({ name: "!!!" }), []);
});

test("PeerAgentReporter fetches the card with bearer and reports it", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  let seen: { url: string; auth: string | null } | undefined;
  let reported: unknown;
  const r = new PeerAgentReporter({
    a2aBaseUrl: "http://h:9900/",
    bearer: "tok",
    peerId: "peer_1",
    privateKey,
    hub: { reportPeerAgents: async (p) => void (reported = p.agents) },
    fetch: (async (url: string, init: RequestInit) => {
      seen = { url, auth: new Headers(init.headers).get("authorization") };
      return new Response(JSON.stringify({ name: "hermes" }), { status: 200 });
    }) as unknown as typeof fetch,
  });
  await r.reportOnce();
  assert.equal(seen?.url, "http://h:9900/.well-known/agent-card.json");
  assert.equal(seen?.auth, "Bearer tok");
  assert.deepEqual(reported, [{ id: "hermes", name: "hermes" }]);
});

test("a runtime whose program is missing reports no agent and does not read the card", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  let fetched = false;
  let reported: unknown;
  const logs: string[] = [];
  const r = new PeerAgentReporter({
    a2aBaseUrl: "http://h",
    bearer: "t",
    peerId: "p",
    privateKey,
    runtime: "hermes",
    env: { PATH: "/no/such/bin" },
    hub: { reportPeerAgents: async (p) => void (reported = p.agents) },
    fetch: (async () => {
      fetched = true;
      return new Response(JSON.stringify({ name: "Hermes" }), { status: 200 });
    }) as unknown as typeof fetch,
    log: (l) => logs.push(l),
  });
  await r.reportOnce();
  assert.equal(fetched, false);
  assert.deepEqual(reported, []);
  assert.match(logs.join("\n"), /hermes is not installed/);
});

test("PeerAgentReporter logs and swallows failures", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const logs: string[] = [];
  const r = new PeerAgentReporter({
    a2aBaseUrl: "http://h",
    bearer: "t",
    peerId: "p",
    privateKey,
    hub: { reportPeerAgents: async () => undefined },
    fetch: (async () => new Response("no", { status: 500 })) as unknown as typeof fetch,
    log: (l) => logs.push(l),
  });
  await r.reportOnce();
  assert.match(logs[0] ?? "", /HTTP 500/);
});

test("a report the Hub refuses at start (owner has not approved yet) is retried soon, not after ten minutes", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  let calls = 0;
  const r = new PeerAgentReporter({
    a2aBaseUrl: "http://h:9900",
    bearer: "tok",
    peerId: "peer_1",
    privateKey,
    hub: {
      reportPeerAgents: async () => {
        calls++;
        if (calls === 1) throw new Error("hub request failed: 401 Unauthorized");
      },
    },
    fetch: (async () => new Response(JSON.stringify({ name: "hermes" }), { status: 200 })) as unknown as typeof fetch,
    intervalMs: 3_600_000,
  });
  assert.equal(await r.reportOnce(), false);
  assert.equal(await r.reportOnce(), true);
  assert.equal(calls, 2);
});
