import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentRouter } from "./agent-route.js";
import type { FetchLike } from "./a2a-adapter.js";

const BASE = "http://127.0.0.1:9900";

function cards(map: Record<string, unknown>): { fetch: FetchLike; urls: string[]; auth: string[] } {
  const urls: string[] = [];
  const auth: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    urls.push(url);
    auth.push((init.headers as Record<string, string>)["authorization"] ?? "");
    const card = map[url];
    return card === undefined ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(card), { status: 200 });
  };
  return { fetch, urls, auth };
}

const rootCard = { name: "hermes-abc", url: `${BASE}/` };

test("the default agent keeps the base URL, by alias or by its card name", async () => {
  const c = cards({ [`${BASE}/.well-known/agent-card.json`]: rootCard });
  const route = createAgentRouter({ runtime: "hermes", baseUrl: BASE, bearer: () => "tok", fetch: c.fetch });
  assert.equal(await route("default"), BASE);
  assert.equal(await route("hermes-abc"), BASE);
  assert.deepEqual(c.auth.every((a) => a === "Bearer tok"), true);
});

test("OpenClaw answers main as its default agent and cannot route to any other", async () => {
  const c = cards({ [`${BASE}/.well-known/agent-card.json`]: { name: "gateway" } });
  const route = createAgentRouter({ runtime: "openclaw", baseUrl: BASE, bearer: () => "t", fetch: c.fetch });
  assert.equal(await route("main"), BASE);
  assert.equal(await route("reader"), null);
  assert.equal(c.urls.some((u) => u.includes("/reader")), false, "no probing of other paths for OpenClaw");
});

test("a Hermes profile counts only when its own card names its own path", async () => {
  const c = cards({
    [`${BASE}/.well-known/agent-card.json`]: rootCard,
    [`${BASE}/reader/.well-known/agent-card.json`]: { name: "Hermes reader", url: `${BASE}/reader/` },
    // Hermes answers an unknown path with the default agent: its card says the root URL.
    [`${BASE}/ghost/.well-known/agent-card.json`]: rootCard,
  });
  const route = createAgentRouter({ runtime: "hermes", baseUrl: BASE, bearer: () => "t", fetch: c.fetch });
  assert.equal(await route("reader"), `${BASE}/reader`);
  assert.equal(await route("ghost"), null);
  assert.equal(await route("missing"), null);
});

test("claude and codex have no routes beyond their default; bad names are refused before any request", async () => {
  const c = cards({ [`${BASE}/.well-known/agent-card.json`]: { name: "claude-coder" } });
  const route = createAgentRouter({ runtime: "claude", baseUrl: BASE, bearer: () => "t", fetch: c.fetch });
  assert.equal(await route("claude-coder"), BASE);
  assert.equal(await route("other"), null);
  const before = c.urls.length;
  assert.equal(await route("../x"), null);
  assert.equal(await route("a b"), null);
  assert.equal(c.urls.length, before);
});

test("answers are remembered for a minute, then asked again", async () => {
  const c = cards({ [`${BASE}/reader/.well-known/agent-card.json`]: { name: "r", url: `${BASE}/reader/` } });
  let t = 0;
  const route = createAgentRouter({ runtime: "hermes", baseUrl: BASE, bearer: () => "t", fetch: c.fetch, now: () => t });
  await route("reader");
  await route("reader");
  assert.equal(c.urls.length, 2, "one card for the default id and one for the profile, then remembered");
  t = 61_000;
  await route("reader");
  assert.equal(c.urls.length, 4, "after a minute both cards are fetched again");
});
