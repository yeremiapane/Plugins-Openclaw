import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { allowListOk, extAct, extGet, hermesChannelItems, hermesDetected, hermesModelOf, openclawAccess, openclawPending, hermesMcpAddStdin, hermesMcpCredentialKeys, hermesMcpHeaderAuth, hermesMcpItems, hermesMcpLoginDone, hermesMcpLoginFailure, hermesMcpNotSaved, hermesMcpTokenSummary, markHermesMcpSignIn, mcpUrlAllowed, whatsappPublicIdentity } from "./extensions.js";
import { lastQr } from "./secrets.js";

test("grant adds and removes a plugin on the chosen agents only, keeps the rest, refuses unknown agents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ext-"));
  const f = join(dir, "openclaw.json");
  const doc = { agents: { entries: { a: { tools: { alsoAllow: ["x"] } }, b: {}, c: { model: "m" } } }, other: 1 };
  await writeFile(f, JSON.stringify(doc));
  const act = async (o: object) => extAct("openclaw", f, JSON.stringify(o));
  assert.equal((await act({ action: "grant", kind: "plugin", name: "tavily", targets: "a,b" })).ok, true);
  let d = JSON.parse(await readFile(f, "utf8"));
  assert.deepEqual(d.agents.entries.a.tools.alsoAllow, ["x", "tavily"]);
  assert.deepEqual(d.agents.entries.b.tools.alsoAllow, ["tavily"]);
  assert.equal(d.agents.entries.c.tools, undefined);
  assert.equal(d.other, 1);
  assert.equal((await act({ action: "grant", kind: "plugin", name: "tavily", targets: "*" })).ok, true);
  d = JSON.parse(await readFile(f, "utf8"));
  assert.deepEqual(d.agents.entries.c.tools.alsoAllow, ["tavily"]);
  assert.equal((await act({ action: "revoke", kind: "plugin", name: "tavily", targets: "b" })).ok, true);
  d = JSON.parse(await readFile(f, "utf8"));
  assert.deepEqual(d.agents.entries.b.tools.alsoAllow, []);
  assert.deepEqual(d.agents.entries.a.tools.alsoAllow, ["x", "tavily"]);
  assert.equal((await act({ action: "grant", kind: "plugin", name: "tavily", targets: "nope" })).ok, false);
  assert.equal((await act({ action: "grant", kind: "plugin", name: "tavily" })).ok, false);
  assert.equal((await extAct("hermes", f, JSON.stringify({ action: "grant", kind: "plugin", name: "t", targets: "a" }))).ok, false);
  assert.equal((await act({ action: "enable", kind: "plugin", name: "t", targets: "a" })).ok, false);
});

test("lastQr returns the latest block picture only", () => {
  const q = (c: string): string => Array.from({ length: 12 }, () => c.repeat(20)).join("\n");
  assert.equal(lastQr("scan this\n" + q("█") + "\nwaiting\n" + q("▀") + "\n"), q("▀"));
  assert.equal(lastQr("no picture here"), undefined);
});

test("hermes mcp list json sets aktif or nonaktif and ignores the empty table", () => {
  const on = hermesMcpItems(JSON.stringify([{ name: "apify", transport: "http", target: "https://mcp.apify.com/", enabled: true }]));
  assert.equal(on.length, 1);
  assert.equal(on[0]?.kind, "mcp");
  assert.equal(on[0]?.enabled, true);
  assert.equal(on[0]?.status, "aktif");
  assert.equal(on[0]?.description, "https://mcp.apify.com/");
  const off = hermesMcpItems(JSON.stringify([{ name: "apify", enabled: false, target: "https://mcp.apify.com/" }]));
  assert.equal(off[0]?.enabled, false);
  assert.equal(off[0]?.status, "nonaktif");
  assert.deepEqual(hermesMcpItems("No MCP servers configured."), []);
  assert.deepEqual(hermesMcpItems("  Name             Transport                      Tools        Status\n"), []);
});

test("hermes channel rows read the live env flag and never the token value", () => {
  const rows = hermesChannelItems('WHATSAPP_ENABLED=true\nWHATSAPP_MODE=bot\nTELEGRAM_BOT_TOKEN=\nDISCORD_BOT_TOKEN="abc"\n');
  const wa = rows.find((r) => r.name === "whatsapp");
  assert.equal(wa?.enabled, true);
  assert.equal(wa?.status, "qr");
  assert.equal(wa?.detail, "tersambung · bot");
  assert.equal(rows.find((r) => r.name === "telegram")?.enabled, false);
  assert.equal(rows.find((r) => r.name === "telegram")?.detail, "belum tersambung");
  const discord = rows.find((r) => r.name === "discord");
  assert.equal(discord?.enabled, true);
  assert.equal(discord?.status, "token");
  assert.equal(discord?.detail, "tersambung · token tersimpan, nama bot tidak disimpan di mesin · belum ada id yang diizinkan");
  assert.equal(JSON.stringify(discord).includes("abc"), false);
  assert.equal(rows.some((r) => r.name === "signal"), false);
  const off = hermesChannelItems("WHATSAPP_ENABLED=false\nWHATSAPP_MODE=bot\n");
  assert.equal(off.find((r) => r.name === "whatsapp")?.enabled, false);
  assert.equal(off.find((r) => r.name === "whatsapp")?.detail, "belum tersambung");
  assert.equal(hermesChannelItems('WHATSAPP_ENABLED="yes"\n').find((r) => r.name === "whatsapp")?.enabled, true);
  assert.equal(hermesChannelItems("WHATSAPP_ENABLED=1\n").find((r) => r.name === "whatsapp")?.enabled, true);
  const linked = hermesChannelItems('WHATSAPP_ENABLED=true\nWHATSAPP_MODE=bot\nWHATSAPP_ALLOWED_USERS=*\n', { whatsapp: whatsappPublicIdentity('{"me":{"id":"6281234567890:14@s.whatsapp.net","name":"Toko"},"noiseKey":{"private":{"data":"secret"}}}') });
  assert.equal(linked.find((r) => r.name === "whatsapp")?.detail, "tersambung · bot · Toko · +6281234567890 · terbuka untuk semua orang, kurang aman");
  assert.equal(JSON.stringify(linked).includes("secret"), false);
  assert.deepEqual(hermesMcpTokenSummary('{"access_token":"hidden","expires_at":1893456000,"scope":"tools"}'), { signedIn: true, expires: "2030-01-01 00:00", scope: "tools" });
  assert.equal(hermesMcpTokenSummary('{"access_token":"hidden"}').signedIn, true);
  assert.equal(JSON.stringify(hermesMcpTokenSummary('{"access_token":"hidden-value"}')).includes("hidden-value"), false);
  const listed = hermesChannelItems("WHATSAPP_ENABLED=true\nWHATSAPP_MODE=bot\nWHATSAPP_ALLOWED_USERS=628111111111,628222222222\nTELEGRAM_BOT_TOKEN=hidden-token\nTELEGRAM_ALLOWED_USERS=111,222\n");
  const listedWa = listed.find((r) => r.name === "whatsapp");
  assert.deepEqual(listedWa?.allow, ["628111111111", "628222222222"]);
  assert.match(listedWa?.detail ?? "", /diizinkan: 628111111111, 628222222222/);
  assert.deepEqual(listed.find((r) => r.name === "telegram")?.allow, ["111", "222"]);
  assert.equal(JSON.stringify(listed.find((r) => r.name === "telegram")).includes("hidden-token"), false);
  assert.equal(allowListOk("whatsapp", "628111111111,628222222222"), true);
  assert.equal(allowListOk("whatsapp", "abc"), false);
  assert.equal(allowListOk("discord", "111,222"), true);
  assert.equal(allowListOk("telegram", ""), true);
  assert.equal(allowListOk("slack", "bad id"), false);
});

test("an MCP address must be https and must not carry a credential", async () => {
  assert.equal(mcpUrlAllowed("https://mcp.apify.com/"), true);
  assert.equal(mcpUrlAllowed("http://mcp.apify.com/"), false);
  for (const u of ["https://127.0.0.1/mcp", "https://10.0.0.5/mcp", "https://localhost/mcp", "https://169.254.169.254/", "https://mcp.corp.internal/", "https://[::1]/mcp"]) assert.equal(mcpUrlAllowed(u), false, u);
  assert.equal(mcpUrlAllowed("https://user:token@mcp.apify.com/mcp"), false);
  assert.equal(mcpUrlAllowed("https://mcp.apify.com/mcp?api_key=sk-live"), false);
  assert.equal(mcpUrlAllowed("https://mcp.apify.com/mcp?token=abc"), false);
  assert.equal(mcpUrlAllowed("file:///etc/passwd"), false);
  const f = join(await mkdtemp(join(tmpdir(), "ext-")), "config.yaml");
  const refused = async (url: string): Promise<boolean> => (await extAct("hermes", f, JSON.stringify({ action: "install", kind: "mcp", name: "apify", url }))).ok;
  assert.equal(await refused("http://mcp.apify.com/"), false);
  assert.equal(await refused("https://user:pw@mcp.apify.com/mcp"), false);
});

test("hermes mcp add answers the wizard and treats a cancelled add as a failure", () => {
  assert.equal(hermesMcpAddStdin({ url: true, oauth: false, exists: false }), "n\ny\n");
  assert.equal(hermesMcpAddStdin({ url: true, oauth: false, exists: true }), "y\nn\ny\n");
  assert.equal(hermesMcpAddStdin({ url: true, oauth: true, exists: false }), "y\ny\n");
  assert.equal(hermesMcpAddStdin({ url: true, oauth: true, exists: true }), "y\ny\ny\n");
  assert.equal(hermesMcpAddStdin({ url: false, oauth: false, exists: false }), "y\n");
  assert.equal(hermesMcpAddStdin({ url: false, oauth: false, exists: true }), "y\ny\n");
  assert.equal(hermesMcpNotSaved("  Cancelled.\n"), true);
  assert.equal(hermesMcpNotSaved("  Cancelled — server not saved.\n"), true);
  assert.equal(hermesMcpNotSaved("  Failed to connect: 401\n"), true);
  assert.equal(hermesMcpNotSaved("  ✓ Saved 'apify' to /home/hermes/.hermes/config.yaml (3/3 tools enabled)\n"), false);
  assert.equal(hermesMcpNotSaved("  ✓ Saved 'apify' to config (disabled)\n"), false);
  assert.equal(hermesMcpLoginDone("  Authentication failed: denied\n", 0), false);
  assert.equal(hermesMcpLoginDone("  no OAuth token was obtained — authentication did not complete.\n", 0), false);
  assert.equal(hermesMcpLoginDone("  ✓ Authenticated — 4 tool(s) available\n  ✓ Saved auth: oauth for 'github'\n", 0), true);
  assert.equal(hermesMcpLoginDone("Authentication failed: Server has no registration endpoint; configure oauth.client_id", 0), false);
  assert.match(hermesMcpLoginFailure("Server has no registration endpoint; configure oauth.client_id") ?? "", /token akses/);
  assert.equal(hermesMcpLoginFailure("Authentication failed: denied"), undefined);
  assert.deepEqual(hermesMcpCredentialKeys("github", "token"), [{ key: "mcp_servers.github.headers.Authorization", source: "token" }]);
  assert.deepEqual(hermesMcpCredentialKeys("github", "oauth")?.map((s) => s.key), ["mcp_servers.github.auth", "mcp_servers.github.oauth.client_id", "mcp_servers.github.oauth.client_secret"]);
  assert.equal(hermesMcpCredentialKeys("git.hub", "token"), undefined);
  assert.equal(hermesMcpCredentialKeys("../x", "oauth"), undefined);
  const yaml = "model:\n  provider: xai\nmcp_servers:\n  apify:\n    url: https://mcp.apify.com/\n    auth: oauth\n  github:\n    url: https://api.githubcopilot.com/mcp/\n    headers:\n      Authorization: Bearer hidden\n";
  assert.deepEqual(hermesMcpHeaderAuth(yaml), ["github"]);
  const marked = markHermesMcpSignIn(hermesMcpItems(JSON.stringify([{ name: "apify", enabled: true, target: "https://mcp.apify.com/" }, { name: "github", enabled: true, target: "https://api.githubcopilot.com/mcp/" }])), new Set(["apify"]));
  assert.equal(marked[0]?.signedIn, true);
  assert.equal(marked[1]?.signedIn, false);
});

test("requests are validated before any command runs", async () => {
  const f = join(await mkdtemp(join(tmpdir(), "ext-")), "config.yaml");
  assert.equal((await extGet("hermes", f, "nope")).ok, false);
  assert.equal((await extGet("hermes", f, JSON.stringify({ action: "info", kind: "plugin", name: "../x" }))).ok, false);
  assert.equal((await extGet("hermes", f, JSON.stringify({ action: "search", query: "-x" }))).ok, false);
  const bad = async (o: object): Promise<boolean> => (await extAct("hermes", f, JSON.stringify(o))).ok;
  assert.equal(await bad({ action: "install", kind: "plugin", source: "--force" }), false);
  assert.equal(await bad({ action: "install", kind: "plugin", source: "a b" }), false);
  assert.equal(await bad({ action: "install", kind: "plugin", source: "x;rm" }), false);
  assert.equal(await bad({ action: "remove", kind: "plugin", name: "a/../b" }), false);
  assert.equal(await bad({ action: "install", kind: "mcp", name: "m", url: "file:///etc/passwd" }), false);
  assert.equal(await bad({ action: "install", kind: "mcp", name: "m", url: "https://x.example/mcp", command: "npx" }), false);
  assert.equal(await bad({ action: "install", kind: "channel", name: "whatsapp" }), false);
  assert.equal(await bad({ action: "setenv", kind: "plugin", name: "p", envName: "PATH", sealed: "x" }), false);
  assert.equal(await bad({ action: "login", kind: "plugin", name: "p" }), false);
  assert.equal((await extGet("hermes", undefined, "{}")).ok, false);
});

test("detected telegram accounts and chats come from the pairing store and channel directory", () => {
  const d = hermesDetected("telegram", {
    pending: { abc: { user_id: "111", user_name: "Nadia", hash: "secret", salt: "s" } },
    approved: { "222": { user_name: "Budi", approved_at: 1 }, "111": { user_name: "dup" } },
    directory: { platforms: { telegram: [{ id: "-100", name: "Tim Ops", type: "group" }], a2a: [{ id: "x", name: "n", type: "dm" }] } },
  });
  assert.deepEqual(d.accounts, [{ id: "111", name: "Nadia", state: "waiting" }, { id: "222", name: "Budi", state: "approved", src: "pairing" }]);
  assert.deepEqual(d.chats, [{ id: "-100", name: "Tim Ops", type: "group" }]);
  assert.equal(JSON.stringify(d).includes("secret"), false);
  const rows = hermesChannelItems("TELEGRAM_BOT_TOKEN=x\n", { detected: { telegram: d } });
  assert.equal(rows.find((r) => r.name === "telegram")?.detected?.chats.length, 1);
  assert.equal(hermesChannelItems("TELEGRAM_BOT_TOKEN=\n", { detected: { telegram: d } }).find((r) => r.name === "telegram")?.detected, undefined);
  assert.deepEqual(hermesDetected("telegram", {}), { accounts: [], chats: [] });
});

test("waiting pairing requests carry what approve needs and expired ones are dropped", () => {
  const now = 10_000;
  const d = hermesDetected("telegram", {
    now,
    pending: {
      "12c5859badf5f8e3": { user_id: "111", user_name: "Nadia", created_at: now - 60, hash: "h", salt: "s" },
      "aaaaaaaaaaaaaaaa": { user_id: "222", user_name: "Lama", created_at: now - 7200 },
    },
  });
  assert.deepEqual(d.accounts.map((a) => [a.id, a.state, a.ref]), [["111", "waiting", "12c5859badf5f8e3"]]);
  const o = openclawPending({ channel: "telegram", requests: [{ id: "9", code: "ABCD1234", createdAt: "2026-12-14T01:00:00Z", meta: { senderId: "555", username: "budi", accountId: "work" } }, { id: "x", code: "bad code!" }] });
  assert.deepEqual(o.accounts, [{ id: "555", name: "budi", state: "waiting", ref: "ABCD1234", account: "work", since: "2026-12-14T01:00:00Z" }]);
  assert.deepEqual(openclawPending(undefined).accounts, []);
});

test("a list can ask for only the profiles, so no CLI is started, and the answer is kept for a while", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ext-scope-"));
  const f = join(dir, "config.yaml");
  await writeFile(f, "model:\n  default: m1\n");
  await mkdir(join(dir, "profiles", "work"), { recursive: true });
  const ask = async (o: object) => extGet("hermes", f, JSON.stringify({ action: "list", ...o }));
  const r = await ask({ scope: "targets" });
  assert.equal(r.ok, true);
  const body = JSON.parse(r.content ?? "{}") as { items: unknown[]; targets: Array<{ id: string }>; channels: unknown[] };
  assert.deepEqual(body.targets.map((t) => t.id), ["default", "work"]);
  assert.deepEqual(body.items, []);
  assert.deepEqual(body.channels, []);
  // A profile added now is not seen by the next plain ask (kept), but is by a reload (fresh).
  await mkdir(join(dir, "profiles", "extra"), { recursive: true });
  assert.equal((JSON.parse((await ask({ scope: "targets" })).content ?? "{}") as { targets: unknown[] }).targets.length, 2);
  assert.equal((JSON.parse((await ask({ scope: "targets", fresh: true })).content ?? "{}") as { targets: unknown[] }).targets.length, 3);
});

test("people and groups that can be removed are listed for Hermes and OpenClaw", async () => {
  const h = hermesDetected("telegram", { approved: { "222": { user_name: "Budi" } }, directory: { platforms: { telegram: [{ id: "-100", name: "Tim", type: "group" }] } }, allowedUsers: ["222", "333", "*"], allowedChats: ["-100", "-200"] });
  assert.deepEqual(h.accounts.map((a) => [a.id, a.src]), [["222", "pairing"], ["333", "allowlist"]]);
  assert.deepEqual(h.chats.map((x) => [x.id, x.allowed]), [["-100", true], ["-200", true]]);
  const o = openclawAccess({ allowFrom: ["telegram:111", "*"], groups: { "*": {}, "-1001": {} }, accounts: { work: { allowFrom: ["444"], groups: { "-1002": {} } } } }, [{ account: "default", entry: "555" }, { account: "work", entry: "111" }]);
  assert.deepEqual(o.accounts.map((a) => [a.id, a.src, a.account]), [["555", "pairing", undefined], ["111", "pairing", "work"], ["444", "allowlist", "work"]]);
  assert.deepEqual(o.chats.map((x) => x.id), ["-1001", "-1002"]);
});

test("revoke needs a valid id and says whether it is a person or a group", async () => {
  const f = join(tmpdir(), "zz-revoke-" + String(process.pid), "x.yaml");
  for (const q of [{ ref: "*", scope: "user" }, { ref: "a b", scope: "user" }, { ref: "1", scope: "other" }, { ref: "1" }]) {
    const r = await extAct("hermes", f, JSON.stringify({ action: "remove-access", kind: "channel", name: "telegram", ...q }));
    assert.equal(r.ok, false);
  }
});

test("the model of a Hermes profile is read from its config without starting the CLI", () => {
  assert.equal(hermesModelOf('model:\n  # note\n  default: "grok-4.3"\n\n  provider: auto\nother: 1\n'), "grok-4.3");
  assert.equal(hermesModelOf("model:\n  model: gpt-x # c\n"), "gpt-x");
  assert.equal(hermesModelOf("model: plain\n"), "plain");
  assert.equal(hermesModelOf("display:\n  a: 1\n"), "—");
});
