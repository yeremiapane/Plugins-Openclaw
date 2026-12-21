import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatPolicy, readAgentConfig, writeAgentConfig } from "./agentconfig.js";

const dir = () => mkdtemp(join(tmpdir(), "agentcfg-"));
const vals = async (rt: Parameters<typeof readAgentConfig>[0], f: string) => {
  const r = await readAgentConfig(rt, f);
  assert.ok(r.ok, r.message);
  return Object.fromEntries((JSON.parse(r.content!).fields as Array<{ key: string; value?: unknown }>).map((x) => [x.key, x.value]));
};

test("codex toml: edits top-level keys, keeps comments and tables", async () => {
  const f = join(await dir(), "config.toml");
  await writeFile(f, 'model = "a" # keep\nmodel_reasoning_effort = "medium"\n\n[tui]\nmodel = "table-one"\n');
  const r = await writeAgentConfig("codex", f, '{"model":"gpt-x","sandboxMode":"workspace-write"}');
  assert.ok(r.ok, r.message);
  const t = await readFile(f, "utf8");
  assert.match(t, /^model = "gpt-x" # keep$/m);
  assert.match(t, /sandbox_mode = "workspace-write"\n\n\[tui\]\nmodel = "table-one"/);
  assert.equal((await vals("codex", f)).model, "gpt-x");
  assert.equal((await readdir(join(f, ".."))).filter((n) => n.includes("superlink-bak")).length, 1);
});

test("hermes yaml: edits a nested scalar and keeps comments", async () => {
  const f = join(await dir(), "config.yaml");
  await writeFile(f, '# top\nmodel:\n  default: "grok" # why\n  provider: "xai"\nagent:\n  max_turns: 150\nother:\n  x: 1\n');
  const r = await writeAgentConfig("hermes", f, '{"model":"grok-5","maxTurns":40}');
  assert.ok(r.ok, r.message);
  const t = await readFile(f, "utf8");
  assert.match(t, /default: "grok-5" # why/);
  assert.match(t, /max_turns: 40/);
  assert.match(t, /^# top/);
  assert.match(t, /other:\n  x: 1/);
});

test("hermes yaml: adds a missing key and a missing section", async () => {
  const f = join(await dir(), "config.yaml");
  await writeFile(f, "model:\n  default: a\n");
  assert.ok((await writeAgentConfig("hermes", f, '{"provider":"p","maxTurns":9}')).ok);
  const v = await vals("hermes", f);
  assert.equal(v.provider, "p");
  assert.equal(v.maxTurns, 9);
  assert.equal(v.model, "a");
});

test("json: claude creates a missing file; openclaw edits nested and keeps other keys", async () => {
  const d = await dir();
  const c = join(d, "settings.json");
  assert.ok((await writeAgentConfig("claude", c, '{"permissionMode":"plan"}')).ok);
  assert.equal((await vals("claude", c)).permissionMode, "plan");
  const o = join(d, "openclaw.json");
  await writeFile(o, JSON.stringify({ gateway: { port: 1 }, agents: { defaults: { model: { primary: "x/y" } } } }));
  assert.ok((await writeAgentConfig("openclaw", o, '{"model":"a/b","heartbeat":"30m"}')).ok);
  const j = JSON.parse(await readFile(o, "utf8"));
  assert.equal(j.agents.defaults.model.primary, "a/b");
  assert.equal(j.agents.defaults.heartbeat.every, "30m");
  assert.equal(j.gateway.port, 1);
});

test("rejects unsafe or unknown values and leaves the file untouched", async () => {
  const f = join(await dir(), "config.toml");
  const orig = 'model = "a"\n';
  await writeFile(f, orig);
  for (const p of ['{"sandboxMode":"danger-full-access"}', '{"approvalPolicy":"never"}', '{"model":"a b"}', '{"model":"x\\"y"}', '{"secret":"x"}', '{"model":5}', "nope"]) {
    const r = await writeAgentConfig("codex", f, p);
    assert.equal(r.ok, false, p);
  }
  assert.equal(await readFile(f, "utf8"), orig);
  assert.equal((await writeAgentConfig("hermes", f, '{"maxTurns":0}')).ok, false);
});

test("broken files fail cleanly; empty and missing files are handled", async () => {
  const d = await dir();
  const bad = join(d, "s.json");
  await writeFile(bad, "{not json");
  assert.equal((await readAgentConfig("claude", bad)).ok, false);
  assert.equal((await writeAgentConfig("claude", bad, '{"model":"sonnet"}')).ok, false);
  assert.equal(await readFile(bad, "utf8"), "{not json");
  const empty = join(d, "e.json");
  await writeFile(empty, "");
  assert.ok((await writeAgentConfig("claude", empty, '{"model":"sonnet"}')).ok);
  const missing = join(d, "none.yaml");
  assert.equal((await writeAgentConfig("hermes", missing, '{"model":"a"}')).ok, false);
  const r = await readAgentConfig("hermes", missing);
  assert.ok(r.ok && JSON.parse(r.content!).exists === false);
  assert.equal((await writeAgentConfig("codex", undefined, '{"model":"a"}')).ok, false);
});

test("no change is reported and keeps only 3 backups", async () => {
  const f = join(await dir(), "config.toml");
  await writeFile(f, 'model = "a"\n');
  assert.equal((await writeAgentConfig("codex", f, '{"model":"a"}')).message, "no change");
  for (const m of ["b", "c", "d", "e"]) {
    assert.ok((await writeAgentConfig("codex", f, `{"model":"${m}"}`)).ok);
    await new Promise((r) => setTimeout(r, 1100));
  }
  assert.ok((await readdir(join(f, ".."))).filter((n) => n.includes("superlink-bak")).length <= 3);
});

import { clearOpenclawCatalog, fetchCatalogDocument, listAgentModels, primeOpenclawCatalog, readRawConfig, setHermesCatalogFetch, writeRawConfig } from "./agentconfig.js";

test("risky values need an explicit confirmation", async () => {
  const f = join(await dir(), "config.toml");
  await writeFile(f, 'model = "a"\n');
  assert.equal((await writeAgentConfig("codex", f, '{"approvalPolicy":"never"}')).ok, false);
  assert.ok((await writeAgentConfig("codex", f, '{"approvalPolicy":"never","confirmRisk":true}')).ok);
  assert.match(await readFile(f, "utf8"), /approval_policy = "never"/);
  const c = join(await dir(), "s.json");
  assert.equal((await writeAgentConfig("claude", c, '{"permissionMode":"bypassPermissions"}')).ok, false);
  assert.ok((await writeAgentConfig("claude", c, '{"permissionMode":"bypassPermissions","confirmRisk":true,"includeCoAuthoredBy":false,"cleanupPeriodDays":30}')).ok);
  assert.deepEqual(JSON.parse(await readFile(c, "utf8")), { permissions: { defaultMode: "bypassPermissions" }, includeCoAuthoredBy: false, cleanupPeriodDays: 30 });
});

test("model catalog: hermes, codex, claude from local files", async () => {
  const d = await dir();
  const f = join(d, "config.yaml");
  await writeFile(f, "model:\n  default: a\n");
  await writeFile(join(d, "models_dev_cache.json"), JSON.stringify({ xai: { name: "xAI", models: { "grok-1": { name: "Grok 1" } } }, openai: { name: "OpenAI", models: {} } }));
  const p = JSON.parse((await listAgentModels("hermes", f)).content!);
  assert.deepEqual(p.options.map((o: { id: string }) => o.id), ["openai", "xai"]);
  assert.deepEqual(JSON.parse((await listAgentModels("hermes", f, "xai")).content!).options, [{ id: "grok-1", name: "Grok 1" }]);
  setHermesCatalogFetch(async () => { throw new Error("offline"); });
  try {
    const missing = await listAgentModels("hermes", join(await dir(), "x.yaml"));
    assert.equal(missing.ok, false);
    assert.match(missing.message, /tidak bisa diunduh/);
  } finally {
    setHermesCatalogFetch(undefined);
  }
  const t = join(d, "config.toml");
  await writeFile(t, "model = \"a\"\n[model_providers.local]\nname = \"x\"\n");
  await writeFile(join(d, "models_cache.json"), JSON.stringify({ models: [{ slug: "m1", display_name: "M1", visibility: "list" }, { slug: "h", visibility: "hide" }] }));
  assert.deepEqual(JSON.parse((await listAgentModels("codex", t)).content!).options.map((o: { id: string }) => o.id), ["openai", "local"]);
  assert.deepEqual(JSON.parse((await listAgentModels("codex", t, "openai")).content!).options, [{ id: "m1", name: "M1" }]);
  assert.ok(JSON.parse((await listAgentModels("claude", undefined, "anthropic")).content!).options.some((o: { id: string }) => o.id === "sonnet"));
});

test("openclaw catalog answers providers and one provider from the same list", async () => {
  primeOpenclawCatalog([{ id: "xai/grok", name: "Grok" }, { id: "openai/gpt", name: "GPT" }]);
  try {
    const providers = JSON.parse((await listAgentModels("openclaw", undefined)).content!) as { options: Array<{ id: string }> };
    assert.deepEqual(providers.options.map((o) => o.id), ["openai", "xai"]);
    const models = JSON.parse((await listAgentModels("openclaw", undefined, "xai")).content!) as { options: Array<{ id: string }> };
    assert.deepEqual(models.options, [{ id: "xai/grok", name: "Grok" }]);
  } finally {
    clearOpenclawCatalog();
  }
});

test("raw editor hides secrets and restores them on save", async () => {
  const f = join(await dir(), "openclaw.json");
  const orig = JSON.stringify({ gateway: { auth: { token: "tok-123" } }, models: { providers: { a: { apiKey: "sk-AAA" }, b: { apiKey: "sk-BBB" } } }, name: "x" }, null, 2);
  await writeFile(f, orig);
  const shown = (await readRawConfig("openclaw", f)).content!;
  assert.ok(!shown.includes("tok-123") && !shown.includes("sk-AAA") && !shown.includes("sk-BBB"));
  assert.match(shown, /__KEPT_SECRET_0__/);
  // edit something else, drop the first provider, keep the rest
  const edited = shown.replace('"name": "x"', '"name": "renamed"');
  assert.ok((await writeRawConfig("openclaw", f, edited)).ok);
  const j = JSON.parse(await readFile(f, "utf8"));
  assert.equal(j.name, "renamed");
  assert.equal(j.gateway.auth.token, "tok-123");
  assert.equal(j.models.providers.b.apiKey, "sk-BBB");
  // a replaced secret is written as typed; a made-up placeholder is refused; bad JSON is refused
  const before = await readFile(f, "utf8");
  assert.equal((await writeRawConfig("openclaw", f, shown.replace("__KEPT_SECRET_0__", "__KEPT_SECRET_99__"))).ok, false);
  assert.equal((await writeRawConfig("openclaw", f, "{oops")).ok, false);
  assert.equal(await readFile(f, "utf8"), before);
  assert.equal((await writeRawConfig("openclaw", f, shown.replace('"__KEPT_SECRET_0__"', '"new-token"'))).ok, true);
  assert.equal(JSON.parse(await readFile(f, "utf8")).gateway.auth.token, "new-token");
});

test("raw editor for yaml and toml: comments kept, secrets hidden, tabs refused", async () => {
  const d = await dir();
  const y = join(d, "c.yaml");
  await writeFile(y, "# hi\nmodel:\n  api_key: sk-xyz # note\n  default: a\n");
  const shown = (await readRawConfig("hermes", y)).content!;
  assert.ok(!shown.includes("sk-xyz") && shown.includes("# hi"));
  assert.ok((await writeRawConfig("hermes", y, shown.replace("default: a", "default: b"))).ok);
  assert.equal(await readFile(y, "utf8"), "# hi\nmodel:\n  api_key: sk-xyz # note\n  default: b\n");
  assert.equal((await writeRawConfig("hermes", y, "model:\n\tx: 1\n")).ok, false);
  const t = join(d, "c.toml");
  await writeFile(t, 'model = "a"\n[x]\ntoken = "t1"\n');
  assert.equal((await writeRawConfig("codex", t, 'model = "a"\n[x\n')).ok, false);
  assert.ok((await writeRawConfig("codex", t, (await readRawConfig("codex", t)).content!.replace('"a"', '"b"'))).ok);
  assert.equal(await readFile(t, "utf8"), 'model = "b"\n[x]\ntoken = "t1"\n');
});

test("hermes catalog is downloaded once when the cache file is missing", async () => {
  const d = await dir();
  const f = join(d, "config.yaml");
  await writeFile(f, "model:\n  default: stub\n");
  let calls = 0;
  setHermesCatalogFetch(async (url) => {
    calls += 1;
    assert.equal(url, "https://mirror.example/api.json");
    return { local: { name: "Lokal", api: "http://127.0.0.1:9/v1", models: { stub: { name: "Stub" } } } };
  });
  try {
    await writeFile(f, "model:\n  default: stub\nmodels_dev:\n  url: https://mirror.example/api.json\n");
    const first = JSON.parse((await listAgentModels("hermes", f)).content!) as { options: Array<{ id: string; baseUrl?: string }> };
    assert.equal(calls, 1);
    assert.equal(first.options.find((o) => o.id === "local")?.baseUrl, undefined);
    assert.equal(JSON.parse(await readFile(join(d, "models_dev_cache.json"), "utf8")).local.name, "Lokal");
    const second = JSON.parse((await listAgentModels("hermes", f, "local")).content!) as { options: Array<{ id: string }> };
    assert.equal(calls, 1, "the saved file is reused");
    assert.deepEqual(second.options, [{ id: "stub", name: "Stub" }]);
  } finally {
    setHermesCatalogFetch(undefined);
  }
});

test("hermes: base URL can be cleared and the catalog offers each provider's address", async () => {
  const d = await dir();
  const f = join(d, "config.yaml");
  await writeFile(f, 'model:\n  provider: "xai"\n  base_url: "https://api.x.ai/v1"\n');
  assert.ok((await writeAgentConfig("hermes", f, '{"provider":"openrouter","baseUrl":"https://openrouter.ai/api/v1"}')).ok);
  assert.equal((await vals("hermes", f)).baseUrl, "https://openrouter.ai/api/v1");
  assert.ok((await writeAgentConfig("hermes", f, '{"baseUrl":""}')).ok);
  assert.equal((await vals("hermes", f)).baseUrl ?? "", "");
  assert.equal((await writeAgentConfig("hermes", f, '{"provider":""}')).ok, false); // other fields are not clearable
  await writeFile(join(d, "models_dev_cache.json"), JSON.stringify({ openrouter: { name: "OpenRouter", api: "https://openrouter.ai/api/v1" }, xai: { name: "xAI" } }));
  const r = await listAgentModels("hermes", f);
  const o = (JSON.parse(r.content!) as { options: { id: string; baseUrl?: string }[] }).options;
  assert.equal(o.find((x) => x.id === "openrouter")?.baseUrl, "https://openrouter.ai/api/v1");
  assert.equal(o.find((x) => x.id === "xai")?.baseUrl, undefined);
});

test("raw editor refuses a secret placeholder moved onto another key", async () => {
  const f = join(await dir(), "openclaw.json");
  await writeFile(f, JSON.stringify({ gateway: { auth: { token: "tok-123" } }, name: "x" }, null, 2));
  const shown = (await readRawConfig("openclaw", f)).content!;
  const moved = shown.replace('"name": "x"', '"name": "__KEPT_SECRET_0__"');
  assert.equal((await writeRawConfig("openclaw", f, moved)).ok, false);
  const j = JSON.parse(await readFile(f, "utf8"));
  assert.equal(j.name, "x");
  assert.equal(j.gateway.auth.token, "tok-123");
});

test("raw editor masks json arrays, yaml lists and toml inline tables", async () => {
  const d = await dir();
  const j = join(d, "one.json");
  await writeFile(j, '{"name":"x","api_keys":["sk-array"],"token":"sk-one"}\n');
  const shown = (await readRawConfig("openclaw", j)).content!;
  assert.equal(shown.includes("sk-array"), false);
  assert.equal(shown.includes("sk-one"), false);
  assert.equal((await writeRawConfig("openclaw", j, shown.replace('"name": "x"', '"name": "y"'))).ok, true);
  const back = JSON.parse(await readFile(j, "utf8"));
  assert.equal(back.name, "y");
  assert.deepEqual(back.api_keys, ["sk-array"]);
  assert.equal(back.token, "sk-one");

  const y = join(d, "list.yaml");
  await writeFile(y, "api_keys:\n  - sk-list\nname: a\n");
  const yaml = (await readRawConfig("hermes", y)).content!;
  assert.equal(yaml.includes("sk-list"), false);
  assert.equal((await writeRawConfig("hermes", y, yaml.replace("name: a", "name: b"))).ok, true);
  assert.equal(await readFile(y, "utf8"), "api_keys:\n  - sk-list\nname: b\n");

  const t = join(d, "inline.toml");
  await writeFile(t, 'env = { X_API_KEY = "sk-inline", name = "ok" }\n');
  const toml = (await readRawConfig("codex", t)).content!;
  assert.equal(toml.includes("sk-inline"), false);
  assert.match(toml, /name = "ok"/);
  assert.equal((await writeRawConfig("codex", t, toml)).ok, true);
  assert.equal(await readFile(t, "utf8"), 'env = { X_API_KEY = "sk-inline", name = "ok" }\n');
});

test("raw editor masks a yaml block-scalar secret and writes it back", async () => {
  const y = join(await dir(), "block.yaml");
  await writeFile(y, "model:\n  api_key: |\n    sk-block-secret\n  default: a\n");
  const shown = (await readRawConfig("hermes", y)).content!;
  assert.equal(shown.includes("sk-block-secret"), false);
  assert.match(shown, /__KEPT_SECRET_0__/);
  assert.equal((await writeRawConfig("hermes", y, shown.replace("default: a", "default: b"))).ok, true);
  const back = await readFile(y, "utf8");
  assert.match(back, /sk-block-secret/);
  assert.match(back, /default: b/);
});

test("hermes catalog refuses a redirect to a loopback address and a huge body", async () => {
  const redirected = async (url: string) => {
    if (url === "https://mirror.example/api.json") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } });
    throw new Error(`followed redirect to ${url}`);
  };
  await assert.rejects(() => fetchCatalogDocument("https://mirror.example/api.json", redirected), /catalog redirect refused/);
  const huge = async () => new Response("x".repeat(32), { status: 200, headers: { "content-type": "application/json" } });
  await assert.rejects(() => fetchCatalogDocument("https://mirror.example/api.json", huge, 8), /catalog is too large/);
});

test("hermes catalog does not download a link-local or loopback url", async () => {
  const d = await dir();
  const f = join(d, "config.yaml");
  let calls = 0;
  setHermesCatalogFetch(async () => {
    calls += 1;
    return { local: { name: "Lokal", models: {} } };
  });
  try {
    await writeFile(f, "models_dev:\n  url: https://169.254.169.254/latest/meta-data\n");
    const linkLocal = await listAgentModels("hermes", f);
    assert.equal(calls, 0);
    assert.equal(linkLocal.ok, false);
    await writeFile(f, "models_dev:\n  url: https://127.0.0.1/api.json\n");
    await listAgentModels("hermes", f);
    assert.equal(calls, 0);
  } finally {
    setHermesCatalogFetch(undefined);
  }
});

test("fallback chain: hermes yaml block and openclaw string list round-trip, replace, and clear", async () => {
  const d = await mkdtemp(join(tmpdir(), "fb-"));
  const h = join(d, "config.yaml");
  await writeFile(h, "# keep\nmodel:\n  provider: xai-oauth\n  default: grok\nagent:\n  max_turns: 5\n", "utf8");
  const two = JSON.stringify([{ provider: "openai-codex", model: "gpt-x" }, { provider: "openrouter", model: "anthropic/claude-y" }]);
  assert.ok((await writeAgentConfig("hermes", h, JSON.stringify({ fallbacks: two }))).ok);
  let text = await readFile(h, "utf8");
  assert.match(text, /fallback_model:\n {2}- provider: "openai-codex"\n {4}model: "gpt-x"\n {2}- provider: "openrouter"\n {4}model: "anthropic\/claude-y"/);
  assert.match(text, /^# keep/);
  const read = JSON.parse((await readAgentConfig("hermes", h)).content!) as { fields: Array<{ key: string; value?: string }> };
  assert.deepEqual(JSON.parse(read.fields.find((f) => f.key === "fallbacks")!.value!), JSON.parse(two));
  assert.equal((await writeAgentConfig("hermes", h, JSON.stringify({ fallbacks: two }))).message, "no change");
  assert.ok((await writeAgentConfig("hermes", h, JSON.stringify({ fallbacks: JSON.stringify([{ provider: "nous", model: "m1" }]) }))).ok);
  text = await readFile(h, "utf8");
  assert.equal((text.match(/provider:/g) ?? []).length, 2); // model.provider + one fallback
  assert.match(text, /max_turns: 5/);
  assert.ok((await writeAgentConfig("hermes", h, '{"fallbacks":""}')).ok);
  assert.doesNotMatch(await readFile(h, "utf8"), /fallback_model/);

  const o = join(d, "openclaw.json");
  await writeFile(o, JSON.stringify({ agents: { defaults: { model: { primary: "xai/grok" } } }, other: 1 }), "utf8");
  assert.ok((await writeAgentConfig("openclaw", o, JSON.stringify({ fallbacks: JSON.stringify([{ provider: "anthropic", model: "claude-s" }, { provider: "openai", model: "openai/gpt-z" }]) }))).ok);
  const doc = JSON.parse(await readFile(o, "utf8"));
  assert.deepEqual(doc.agents.defaults.model, { primary: "xai/grok", fallbacks: ["anthropic/claude-s", "openai/gpt-z"] });
  assert.equal(doc.other, 1);
  assert.ok((await writeAgentConfig("openclaw", o, '{"fallbacks":""}')).ok);
  assert.deepEqual(JSON.parse(await readFile(o, "utf8")).agents.defaults.model, { primary: "xai/grok" });

  for (const bad of ["not json", JSON.stringify([{ provider: "x" }]), JSON.stringify(Array(6).fill({ provider: "a", model: "b" })), JSON.stringify([{ provider: "A B", model: "m" }])]) {
    assert.equal((await writeAgentConfig("hermes", h, JSON.stringify({ fallbacks: bad }))).ok, false);
  }
});

test("openclaw per-agent settings: own model wins, defaults are shown as inherited, clearing goes back to default", async () => {
  const f = join(await dir(), "openclaw.json");
  const base = { agents: { defaults: { model: { primary: "xai/grok-4.5" }, thinkingDefault: "low" }, entries: { main: {}, bob: { model: "openai/gpt-x" }, amy: { name: "Amy" } } }, bindings: [] };
  await writeFile(f, JSON.stringify(base));
  const fields = async (id: string) => Object.fromEntries((JSON.parse((await readAgentConfig("openclaw", f, id)).content!).fields as Array<{ key: string; value?: unknown; inherited?: unknown }>).map((x) => [x.key, x]));
  assert.equal((await fields("bob"))["model"]!.value, "openai/gpt-x");
  assert.equal((await fields("amy"))["model"]!.inherited, "xai/grok-4.5");
  assert.equal((await fields("amy"))["thinkingDefault"]!.inherited, "low");
  let r = await writeAgentConfig("openclaw", f, '{"model":"anthropic/claude-x","thinkingDefault":"high"}', "amy");
  assert.ok(r.ok, r.message);
  let doc = JSON.parse(await readFile(f, "utf8"));
  assert.deepEqual(doc.agents.entries.amy.model, { primary: "anthropic/claude-x" });
  assert.equal(doc.agents.entries.amy.thinkingDefault, "high");
  assert.equal(doc.agents.defaults.model.primary, "xai/grok-4.5", "defaults untouched");
  assert.equal(doc.agents.entries.bob.model, "openai/gpt-x", "other agents untouched");
  r = await writeAgentConfig("openclaw", f, '{"model":"","thinkingDefault":""}', "amy");
  assert.ok(r.ok, r.message);
  doc = JSON.parse(await readFile(f, "utf8"));
  assert.equal(doc.agents.entries.amy.model.primary, undefined);
  assert.equal(doc.agents.entries.amy.thinkingDefault, undefined);
  assert.equal((await writeAgentConfig("openclaw", f, '{"model":"a/b"}', "ghost")).ok, false);
  assert.equal((await writeAgentConfig("openclaw", f, '{"model":"a/b"}', "../x")).ok, false);
});

test("chat policy names how each runtime decides who may chat", () => {
  assert.equal(chatPolicy("openclaw").kind, "binding");
  assert.equal(chatPolicy("hermes").kind, "allow");
  assert.equal(chatPolicy("claude").kind, "none");
  assert.equal(chatPolicy("codex").kind, "none");
});

test("openclaw routes: add and remove need confirmation, clashes and broad routes are refused", async () => {
  const f = join(await dir(), "openclaw.json");
  const peer = { agentId: "bob", match: { channel: "whatsapp", peer: { kind: "direct", id: "+6281" } } };
  await writeFile(f, JSON.stringify({ channels: { whatsapp: {} }, agents: { defaults: {}, entries: { amy: {}, bob: {} } }, bindings: [peer] }));
  const routes = async (id: string) => JSON.parse((await readAgentConfig("openclaw", f, id)).content!);
  assert.deepEqual((await routes("bob")).bindings.map((b: { key: string }) => b.key), ["whatsapp||direct:+6281"]);
  assert.deepEqual((await routes("bob")).channels, ["whatsapp"]);
  assert.equal((await routes("bob")).chat.kind, "binding");
  assert.equal((await writeAgentConfig("openclaw", f, '{"bindAdd":"whatsapp||direct:+6282"}', "amy")).ok, false, "unconfirmed");
  const clash = await writeAgentConfig("openclaw", f, '{"bindAdd":"whatsapp||direct:+6281","confirmRisk":true}', "amy");
  assert.equal(clash.ok, false);
  assert.match(clash.message, /already goes to bob/);
  assert.equal((await writeAgentConfig("openclaw", f, '{"bindAdd":"whatsapp||","confirmRisk":true}', "amy")).ok, false, "whole channel");
  assert.equal((await writeAgentConfig("openclaw", f, '{"bindAdd":"whatsapp||wild:1","confirmRisk":true}', "amy")).ok, false);
  const ok = await writeAgentConfig("openclaw", f, '{"bindAdd":"whatsapp||direct:+6282","confirmRisk":true}', "amy");
  assert.ok(ok.ok, ok.message);
  assert.equal(JSON.parse(await readFile(f, "utf8")).bindings.length, 2);
  assert.equal((await writeAgentConfig("openclaw", f, '{"bindRemove":"whatsapp||direct:+6282","confirmRisk":true}', "bob")).ok, false, "not bob's");
  const rm = await writeAgentConfig("openclaw", f, '{"bindRemove":"whatsapp||direct:+6282","confirmRisk":true}', "amy");
  assert.ok(rm.ok, rm.message);
  assert.deepEqual(JSON.parse(await readFile(f, "utf8")).bindings, [peer]);
});
