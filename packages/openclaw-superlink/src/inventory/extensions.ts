import { chmod, chown, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentRuntime } from "../hub-client/types.js";
import type { ConfigResult } from "./agentconfig.js";
import { asOwner, clean, inPty, modelLogin, openSealed, run, tidy, type LoginSpec } from "./secrets.js";

/**
 * Tools, plugins, MCP servers and chat channels of an agent runtime.
 *
 * Nothing here knows a provider: it asks the agent's own CLI what exists
 * (list/search/info), installs from whatever source the CLI accepts (catalog
 * name, Git or web link, npm), and fills in what the plugin itself declares it
 * needs. Credentials arrive sealed to this machine, are opened here, and go
 * straight to the place the runtime reads them from (never to a log or the argv
 * of a command line when the runtime offers another way).
 */

export type ExtKind = "plugin" | "mcp" | "channel" | "tool";
const KINDS: readonly ExtKind[] = ["plugin", "mcp", "channel", "tool"];

interface Req {
  action?: unknown;
  kind?: unknown;
  name?: unknown;
  query?: unknown;
  source?: unknown;
  url?: unknown;
  command?: unknown;
  args?: unknown;
  auth?: unknown;
  account?: unknown;
  envName?: unknown;
  sealed?: unknown;
  accept?: unknown;
  targets?: unknown;
  loginId?: unknown;
  mode?: unknown;
  repair?: unknown;
  allowed?: unknown;
  code?: unknown;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@/-]{0,127}$/;
const ACCOUNT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const ENV_DENY = /^(PATH|HOME|SHELL|USER|IFS|PWD|TMPDIR|LD_[A-Z_]*|DYLD_[A-Z_]*|NODE_OPTIONS|NODE_PATH|PYTHON[A-Z_]*|PS1|BASH_ENV|ENV)$/;
const ENV_HINT = /\b[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]+)*_(?:API_KEY|TOKEN|KEY|SECRET|PASSWORD|ID)\b/g;

const fail = (message: string): ConfigResult => ({ ok: false, message });
const ok = (message: string, body?: unknown): ConfigResult => ({ ok: true, message, ...(body === undefined ? {} : { content: JSON.stringify(body) }) });

function parse(content: string): Req | undefined {
  try {
    const v = JSON.parse(content) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Req) : undefined;
  } catch {
    return undefined;
  }
}

/** A catalog name, owner/repo, npm spec or https link; never something an option parser could take as a flag. */
function validSource(s: unknown): s is string {
  if (typeof s !== "string" || s.length < 2 || s.length > 300 || s.startsWith("-") || /[\s\x00-\x1f"'`$;&|<>\\]/.test(s)) return false;
  return /^https:\/\//.test(s) || /^git@[\w.-]+:[\w./-]+$/.test(s) || /^(npm:|clawhub:|git\+https:\/\/)?[A-Za-z0-9@][\w.@/:+~#=-]*$/.test(s);
}
const validName = (s: unknown): s is string => typeof s === "string" && NAME_RE.test(s) && !s.includes("..");

// ---- the channels each runtime can connect: how each signs in --------------------------------

export type ChannelAuth = "qr" | "token" | "none";
interface ChannelDef {
  id: string;
  label: string;
  auth: ChannelAuth;
  /** what to ask for, shown to the person */
  hint: string;
  /** Hermes: the setting in its .env that holds the token */
  hermesEnv?: string;
}
const CHANNELS: readonly ChannelDef[] = [
  { id: "whatsapp", label: "WhatsApp", auth: "qr", hint: "Scan the QR code from WhatsApp > Linked devices." },
  { id: "telegram", label: "Telegram", auth: "token", hint: "Bot token from @BotFather.", hermesEnv: "TELEGRAM_BOT_TOKEN" },
  { id: "discord", label: "Discord", auth: "token", hint: "Bot token from the Discord developer portal.", hermesEnv: "DISCORD_BOT_TOKEN" },
  { id: "slack", label: "Slack", auth: "token", hint: "Bot token (xoxb-...) from your Slack app.", hermesEnv: "SLACK_BOT_TOKEN" },
  { id: "signal", label: "Signal", auth: "qr", hint: "Link the device by scanning the QR code in Signal." },
  { id: "matrix", label: "Matrix", auth: "token", hint: "Access token of the bot account." },
  { id: "mattermost", label: "Mattermost", auth: "token", hint: "Bot access token." },
  { id: "line", label: "LINE", auth: "token", hint: "Channel access token." },
  { id: "msteams", label: "Microsoft Teams", auth: "token", hint: "App password of the bot registration." },
  { id: "googlechat", label: "Google Chat", auth: "token", hint: "Service account credentials." },
];
const channelDef = (id: string): ChannelDef | undefined => CHANNELS.find((c) => c.id === id);

// ---- helpers --------------------------------------------------------------------------------

async function cli(cmd: string, args: string[], configFile: string, timeoutMs = 120_000, stdin?: string): Promise<{ code: number; out: string }> {
  const as = await asOwner(configFile);
  return run(cmd, args, { timeoutMs, as, maxOut: 600_000, ...(stdin === undefined ? {} : { stdin }) });
}

const cleanOut = (s: string): string => clean(s).split("\n").filter((l) => !l.trim().startsWith("⚠") && !l.startsWith("[plugins]")).join("\n").trim();

function jsonOf(out: string): unknown {
  const txt = cleanOut(out);
  const start = Math.min(...["[", "{"].map((c) => (txt.indexOf(c) < 0 ? Infinity : txt.indexOf(c))));
  if (!Number.isFinite(start)) return undefined;
  try {
    return JSON.parse(txt.slice(start));
  } catch {
    return undefined;
  }
}

interface Item {
  kind: ExtKind;
  name: string;
  version?: string;
  enabled?: boolean;
  status?: string;
  source?: string;
  description?: string;
}
const short = (s: unknown, n = 240): string | undefined => (typeof s === "string" && s.trim() ? s.replace(/\s+/g, " ").trim().slice(0, n) : undefined);
const asArray = (v: unknown, ...keys: string[]): unknown[] => {
  if (Array.isArray(v)) return v;
  if (typeof v === "object" && v !== null) for (const k of keys) if (Array.isArray((v as Record<string, unknown>)[k])) return (v as Record<string, unknown[]>)[k] as unknown[];
  return [];
};
const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

// Hermes keeps secrets in <settings dir>/.env
const hermesEnvFile = (configFile: string, profile?: string): string => join(dirname(configFile), ...(profile === undefined || profile === "default" ? [] : ["profiles", profile]), ".env");

/** One variable's value from a Hermes .env file (quotes removed), or undefined. */
async function envValue(file: string, name: string): Promise<string | undefined> {
  try {
    for (const l of (await readFile(file, "utf8")).split("\n")) {
      const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(l.trim());
      if (m && m[1] === name) return (m[2] ?? "").replace(/^(["'])(.*)\1$/, "$2");
    }
  } catch {
    /* no file */
  }
  return undefined;
}

async function envNamesSet(file: string): Promise<Set<string>> {
  try {
    return new Set((await readFile(file, "utf8")).split("\n").map((l) => /^([A-Z][A-Z0-9_]*)=.+/.exec(l.trim())?.[1]).filter((x): x is string => x !== undefined));
  } catch {
    return new Set();
  }
}

// Credentials are never written to a settings file from here: Hermes' own `config set` does it
// (per profile), so the runtime decides where and how a value is kept.
const hp = (profile: string | undefined, args: string[]): string[] => (profile === undefined ? args : ["-p", profile, ...args]);

function envHints(text: string): string[] {
  return [...new Set((text.match(ENV_HINT) ?? []).filter((n) => ENV_RE.test(n) && !ENV_DENY.test(n)))].slice(0, 12);
}

// ---- targets: which profiles (Hermes) or agents (OpenClaw) a change applies to ----------------

interface Target {
  id: string;
  label?: string;
}

async function listTargets(runtime: AgentRuntime, configFile: string): Promise<Target[]> {
  if (runtime === "hermes") {
    const out = cleanOut((await cli("hermes", ["profile", "list"], configFile, 60_000)).out).split("\n");
    const start = out.findIndex((l) => /^\s*─{3,}/.test(l));
    const res: Target[] = [];
    for (const l of out.slice(start + 1)) {
      const m = /^\s*[◆*]?\s*([a-z0-9][a-z0-9_-]{0,63})\s+(\S+)/.exec(l);
      if (m) res.push({ id: m[1]!, label: m[2]! });
    }
    return res;
  }
  if (runtime === "openclaw") {
    try {
      const doc = rec(JSON.parse((await readFile(configFile, "utf8")).replace(/^\uFEFF/, "")));
      return Object.keys(rec(rec(doc.agents).entries)).filter((k) => ACCOUNT_RE.test(k)).map((id) => ({ id }));
    } catch {
      return [];
    }
  }
  return [];
}

/** "*" = every one; otherwise a comma list, each checked against what really exists. undefined = the default only. */
async function targetsOf(runtime: AgentRuntime, configFile: string, q: Req): Promise<Array<string | undefined> | string> {
  if (q.targets === undefined || q.targets === "") return [undefined];
  if (typeof q.targets !== "string" || q.targets.length > 400) return "invalid targets";
  const have = (await listTargets(runtime, configFile)).map((x) => x.id);
  if (q.targets === "*") return have.length > 0 ? have : "no targets found";
  const want = q.targets.split(",").map((s) => s.trim()).filter((s) => s !== "");
  const bad = want.filter((w) => !have.includes(w));
  if (want.length === 0 || bad.length > 0) return `unknown target: ${bad.slice(0, 3).join(", ") || "(none)"}`;
  return [...new Set(want)];
}

/** Runs one change for each target and reports them together. */
async function fanout(targets: Array<string | undefined>, fn: (profile: string | undefined) => Promise<ConfigResult>): Promise<ConfigResult> {
  const lines: string[] = [];
  let bad = 0;
  for (const t of targets) {
    const r = await fn(t);
    if (!r.ok) bad += 1;
    lines.push(t === undefined ? r.message : `${t}: ${r.ok ? "ok" : "FAILED"} - ${r.message}`);
  }
  const msg = lines.join(" | ").slice(0, 900);
  return bad === 0 ? ok(msg) : fail(msg);
}

// ---- listing --------------------------------------------------------------------------------

async function listHermes(configFile: string, profile?: string): Promise<Item[]> {
  const items: Item[] = [];
  const p = await cli("hermes", hp(profile, ["plugins", "list", "--json"]), configFile, 60_000);
  for (const e of asArray(jsonOf(p.out), "plugins")) {
    const r = rec(e);
    if (typeof r.name === "string") items.push({ kind: "plugin", name: r.name, ...(short(r.version, 40) ? { version: short(r.version, 40)! } : {}), enabled: r.status === "enabled", status: String(r.status ?? ""), ...(short(r.source, 60) ? { source: short(r.source, 60)! } : {}), ...(short(r.description) ? { description: short(r.description)! } : {}) });
  }
  const m = await cli("hermes", hp(profile, ["mcp", "list"]), configFile, 60_000);
  for (const ln of cleanOut(m.out).split("\n")) {
    const mm = /^\s{1,4}([A-Za-z0-9][\w.-]{0,63})\s{2,}(\S.*)$/.exec(ln);
    if (mm && !/^(Name|Add|hermes)\b/.test(mm[1]!)) items.push({ kind: "mcp", name: mm[1]!, description: short(mm[2], 160)! });
  }
  return items;
}

async function listToolsets(configFile: string): Promise<Item[]> {
  const items: Item[] = [];
  for (const ln of cleanOut((await cli("hermes", ["tools", "list"], configFile, 60_000)).out).split("\n")) {
    const m = /^\s*[✓✗]\s+(enabled|disabled)\s+([a-z][a-z0-9_]{1,40})\s+(.*)$/.exec(ln);
    if (m) items.push({ kind: "tool", name: m[2]!, enabled: m[1] === "enabled", description: short(m[3], 120)! });
  }
  return items;
}

async function listOpenclaw(configFile: string): Promise<Item[]> {
  const items: Item[] = [];
  const p = await cli("openclaw", ["plugins", "list", "--json"], configFile, 90_000);
  for (const e of asArray(jsonOf(p.out), "plugins")) {
    const r = rec(e);
    const id = typeof r.id === "string" ? r.id : undefined;
    if (id) items.push({ kind: "plugin", name: id, ...(short(r.version, 40) ? { version: short(r.version, 40)! } : {}), enabled: r.enabled === true, ...(short(r.status, 40) ? { status: short(r.status, 40)! } : {}), ...(short(r.source, 80) ? { source: short(r.source, 80)! } : {}), ...(short(r.description ?? r.name) ? { description: short(r.description ?? r.name)! } : {}) });
  }
  const m = await cli("openclaw", ["mcp", "list", "--json"], configFile, 60_000);
  const mj = jsonOf(m.out);
  const servers = Array.isArray(mj) ? mj : Object.entries(rec(rec(mj).servers ?? mj)).map(([k, v]) => ({ name: k, ...rec(v) }));
  for (const e of servers) {
    const r = rec(e);
    if (typeof r.name === "string" && NAME_RE.test(r.name)) items.push({ kind: "mcp", name: r.name, enabled: r.disabled !== true, description: short(r.url ?? r.command, 160)! });
  }
  return items;
}

async function listClaude(configFile: string, avail: boolean): Promise<{ items: Item[]; available: Item[] }> {
  const items: Item[] = [];
  const available: Item[] = [];
  const p = await cli("claude", ["plugin", "list", "--json", ...(avail ? ["--available"] : [])], configFile, 90_000);
  const j = jsonOf(p.out);
  for (const e of asArray(rec(j).installed ?? j, "installed")) {
    const r = rec(e);
    if (typeof r.id === "string") items.push({ kind: "plugin", name: r.id, ...(short(r.version, 40) ? { version: short(r.version, 40)! } : {}), enabled: r.enabled === true, ...(short(r.scope, 20) ? { status: short(r.scope, 20)! } : {}) });
  }
  for (const e of asArray(rec(j).available)) {
    const r = rec(e);
    const id = typeof r.pluginId === "string" ? r.pluginId : typeof r.id === "string" ? r.id : typeof r.name === "string" ? r.name : undefined;
    if (id) available.push({ kind: "plugin", name: id, ...(short(r.description) ? { description: short(r.description)! } : {}), ...(short(r.marketplaceName, 60) ? { source: short(r.marketplaceName, 60)! } : {}) });
  }
  const m = await cli("claude", ["mcp", "list"], configFile, 90_000);
  for (const ln of cleanOut(m.out).split("\n")) {
    const mm = /^([A-Za-z0-9][\w.-]{0,63}):\s+(.+?)(?:\s+-\s+(.*))?$/.exec(ln.trim());
    if (mm) items.push({ kind: "mcp", name: mm[1]!, description: short(mm[2], 160)!, ...(mm[3] ? { status: short(mm[3], 40)! } : {}) });
  }
  return { items, available };
}

async function listCodex(configFile: string): Promise<Item[]> {
  const items: Item[] = [];
  const p = await cli("codex", ["plugin", "list"], configFile, 60_000);
  for (const ln of cleanOut(p.out).split("\n")) {
    const mm = /^([A-Za-z0-9][\w.-]*@[\w.-]+)\s+(installed(?:, (?:enabled|disabled))?|available|[\w ,-]+?)\s{2,}(\S+)\s+(.*)$/.exec(ln.trim());
    if (mm && /installed/.test(mm[2]!)) items.push({ kind: "plugin", name: mm[1]!, version: mm[3]!, enabled: /enabled/.test(mm[2]!), source: short(mm[4], 80)! });
  }
  const m = await cli("codex", ["mcp", "list", "--json"], configFile, 60_000);
  for (const e of asArray(jsonOf(m.out))) {
    const r = rec(e);
    const tr = rec(r.transport);
    if (typeof r.name === "string") items.push({ kind: "mcp", name: r.name, enabled: r.enabled !== false, description: short(tr.url ?? tr.command, 160)! });
  }
  return items;
}

async function channelItems(runtime: AgentRuntime, configFile: string): Promise<Item[]> {
  const set = new Set<string>();
  if (runtime === "openclaw") {
    const j = rec(jsonOf((await cli("openclaw", ["channels", "list", "--json"], configFile, 60_000)).out));
    for (const k of Object.keys(rec(j.chat))) set.add(k);
  } else if (runtime === "hermes") {
    const have = await envNamesSet(hermesEnvFile(configFile));
    for (const c of CHANNELS) if (c.hermesEnv && have.has(c.hermesEnv)) set.add(c.id);
  }
  return CHANNELS.filter((c) => (runtime === "openclaw" ? true : runtime === "hermes" ? c.id === "whatsapp" || c.hermesEnv !== undefined : false)).map((c) => ({
    kind: "channel" as const,
    name: c.id,
    enabled: set.has(c.id),
    status: c.auth,
    description: `${c.label}: ${c.hint}`,
  }));
}

// ---- reading --------------------------------------------------------------------------------

/** ext-get: {action: "list" | "search" | "info", kind?, name?, query?} */
export async function extGet(runtime: AgentRuntime, configFile: string | undefined, content: string): Promise<ConfigResult> {
  if (configFile === undefined) return fail("this machine has no settings directory for this agent");
  const q = parse(content);
  if (!q) return fail("invalid request");
  try {
    if (q.action === "list") {
      let items: Item[] = [];
      let available: Item[] = [];
      // Each Hermes CLI call takes seconds on slow disks, so the independent reads run side by side.
      const [main, channels, targets, toolsets] = await Promise.all([
        (async (): Promise<{ items: Item[]; available: Item[] }> => {
          if (runtime === "hermes") return { items: await listHermes(configFile), available: [] };
          if (runtime === "openclaw") return { items: await listOpenclaw(configFile), available: [] };
          if (runtime === "codex") return { items: await listCodex(configFile), available: [] };
          if (runtime === "claude") return await listClaude(configFile, false);
          return { items: [], available: [] };
        })(),
        channelItems(runtime, configFile),
        listTargets(runtime, configFile),
        runtime === "hermes" ? listToolsets(configFile) : Promise.resolve([] as Item[]),
      ]);
      items = main.items;
      available = main.available;
      items.push(...toolsets);
      return ok(`${items.length} installed`, { items, channels, targets, available: available.length, runtime });
    }
    if (q.action === "search") {
      const term = typeof q.query === "string" ? q.query.trim().slice(0, 80) : "";
      if (/[\x00-\x1f"'`$;&|<>\\]/.test(term) || term.startsWith("-")) return fail("invalid search");
      return ok("results", { results: await search(runtime, configFile, term) });
    }
    if (q.action === "info") {
      if (!validName(q.name) || !KINDS.includes(q.kind as ExtKind)) return fail("invalid name");
      return await info(runtime, configFile, q.kind as ExtKind, q.name);
    }
  } catch (e) {
    return fail(e instanceof Error ? e.message.slice(0, 120) : "error");
  }
  return fail("unknown request");
}

async function search(runtime: AgentRuntime, configFile: string, term: string): Promise<Item[]> {
  const out: Item[] = [];
  if (runtime === "hermes") {
    const r = await cli("hermes", ["plugins", "search", ...(term ? [term] : []), "--json"], configFile, 60_000);
    for (const e of asArray(rec(jsonOf(r.out)).results ?? jsonOf(r.out), "results")) {
      const x = rec(e);
      if (typeof x.name === "string") out.push({ kind: "plugin", name: x.name, source: short(x.repo, 200) ?? x.name, ...(short(x.description) ? { description: short(x.description)! } : {}) });
    }
    // bundled plugins are searchable too (Tavily ships with Hermes)
    if (term) {
      const t = term.toLowerCase();
      for (const i of await listHermes(configFile)) if (i.kind === "plugin" && (i.name.toLowerCase().includes(t) || (i.description ?? "").toLowerCase().includes(t)) && !out.some((o) => o.name === i.name)) out.unshift(i);
    }
  } else if (runtime === "openclaw") {
    const r = await cli("openclaw", ["plugins", "search", term || "plugin", "--json", "--limit", "15"], configFile, 90_000);
    for (const e of asArray(rec(jsonOf(r.out)).results ?? jsonOf(r.out), "results")) {
      const p = rec(rec(e).package);
      if (typeof p.name === "string") out.push({ kind: "plugin", name: String(p.displayName ?? p.name), source: `clawhub:${p.name}`, ...(typeof p.latestVersion === "string" ? { version: p.latestVersion } : {}), ...(short(p.summary ?? p.description) ? { description: short(p.summary ?? p.description)! } : {}) });
    }
  } else if (runtime === "claude") {
    const { available } = await listClaude(configFile, true);
    const t = term.toLowerCase();
    for (const a of available) if (!t || a.name.toLowerCase().includes(t) || (a.description ?? "").toLowerCase().includes(t)) out.push(a);
  } else if (runtime === "codex") {
    const r = await cli("codex", ["plugin", "list"], configFile, 60_000);
    const t = term.toLowerCase();
    for (const ln of cleanOut(r.out).split("\n")) {
      const mm = /^([A-Za-z0-9][\w.-]*@[\w.-]+)\s+(.*)$/.exec(ln.trim());
      if (mm && (!t || ln.toLowerCase().includes(t))) out.push({ kind: "plugin", name: mm[1]!, status: short(mm[2], 60)! });
    }
  }
  return out.slice(0, 40);
}

async function info(runtime: AgentRuntime, configFile: string, kind: ExtKind, name: string): Promise<ConfigResult> {
  if (kind === "channel") {
    const c = channelDef(name);
    if (!c) return fail("unknown channel");
    const have = runtime === "hermes" ? await envNamesSet(hermesEnvFile(configFile)) : new Set<string>();
    return ok(c.label, { kind, name, label: c.label, auth: c.auth, hint: c.hint, ...(c.hermesEnv ? { envName: c.hermesEnv, envSet: have.has(c.hermesEnv) } : {}) });
  }
  let text = "";
  if (runtime === "hermes" && kind === "plugin") {
    const a = await cli("hermes", ["plugins", "show", name], configFile, 60_000);
    const b = await cli("hermes", ["plugins", "config", name], configFile, 60_000);
    text = `${cleanOut(a.out)}\n${cleanOut(b.out)}`;
  } else if (runtime === "openclaw" && kind === "plugin") {
    text = cleanOut((await cli("openclaw", ["plugins", "inspect", name, "--json"], configFile, 60_000)).out);
  } else if (runtime === "claude" && kind === "plugin") {
    text = cleanOut((await cli("claude", ["plugin", "details", name], configFile, 60_000)).out);
  } else if (runtime === "codex" && kind === "mcp") {
    text = cleanOut((await cli("codex", ["mcp", "get", name], configFile, 60_000)).out);
  } else if (runtime === "hermes" && kind === "mcp") {
    text = cleanOut((await cli("hermes", ["mcp", "test", name], configFile, 60_000)).out);
  }
  const have = runtime === "hermes" ? await envNamesSet(hermesEnvFile(configFile)) : new Set<string>();
  const env = envHints(text).map((n) => ({ name: n, set: have.has(n) }));
  return ok("details", { kind, name, detail: text.slice(0, 2500), env, canSetEnv: runtime === "hermes" });
}

// ---- changing -------------------------------------------------------------------------------

function loginSpecFor(runtime: AgentRuntime, kind: ExtKind, name: string, account: string | undefined): LoginSpec | string {
  if (kind === "channel") {
    const c = channelDef(name);
    if (!c || c.auth !== "qr") return `${name} does not sign in with a QR code`;
    if (runtime === "openclaw") return { ...inPty(`openclaw --no-color channels login --channel ${name}${account ? ` --account ${account}` : ""}`), needsCode: false, qr: true };
    // The wizard's mode and allow-list are filled in beforehand (prepareHermesWhatsapp); "n" answers its "update allowed users?"
    // and "re-pair?" questions, so a paired account is never cleared by accident. The bridge install can take minutes.
    if (runtime === "hermes" && name === "whatsapp") return { ...inPty("hermes whatsapp"), needsCode: false, qr: true, stdin: "n\nn\n", patient: true };
    return `signing in to ${name} is not supported for ${runtime}`;
  }
  if (kind === "mcp") {
    if (runtime === "hermes") return { cmd: "hermes", args: ["mcp", "login", name], needsCode: false };
    if (runtime === "openclaw") return { ...inPty(`openclaw --no-color mcp login ${name}`), needsCode: false };
    if (runtime === "codex") return { cmd: "codex", args: ["mcp", "login", name], needsCode: false };
    return `${runtime} signs in to MCP servers inside its own session (use /mcp there)`;
  }
  return "plugins sign in through their settings or an API key";
}

/** The Hermes WhatsApp wizard asks for a mode and an allow-list first. Take them from the request and store them with
 * Hermes' own command; once they are saved the wizard goes straight to the QR code. Returns an error message, or undefined. */
async function prepareHermesWhatsapp(configFile: string, q: Req): Promise<string | undefined> {
  const have = await envNamesSet(hermesEnvFile(configFile));
  const current = await envValue(hermesEnvFile(configFile), "WHATSAPP_ALLOWED_USERS");
  const set = async (name: string, value: string): Promise<string | undefined> => {
    const r = await cli("hermes", ["config", "set", name, value], configFile, 60_000, "");
    return r.code === 0 ? undefined : `could not save ${name}: ${tidy(r.out) || `exit ${String(r.code)}`}`;
  };
  // What the form says is what Hermes gets: a value that is sent always replaces the stored one.
  if (q.mode === "bot" || q.mode === "self-chat") {
    const e = await set("WHATSAPP_MODE", q.mode);
    if (e) return e;
  } else if (!have.has("WHATSAPP_MODE")) return "choose how WhatsApp is used first: a separate bot number, or your own number (self-chat)";
  const allowed = typeof q.allowed === "string" ? q.allowed.replace(/\s+/g, "") : "";
  if (allowed !== "") {
    if (!/^(\*|\d{6,15}(,\d{6,15}){0,49})$/.test(allowed)) return "phone numbers: digits with country code, comma-separated (or * for anyone)";
    const e = await set("WHATSAPP_ALLOWED_USERS", allowed);
    if (e) return e;
  } else if (!have.has("WHATSAPP_ALLOWED_USERS")) return "enter the phone numbers that may message the agent (digits with country code, comma-separated), or * for anyone";
  else if (current === "*") return "WhatsApp is currently open to anyone: enter the phone numbers that may message the agent (or * to keep it open on purpose)";
  return undefined;
}

/** ext-act: install, remove, enable, disable, settings, credentials, MCP and channel setup, sign-in. */
export async function extAct(runtime: AgentRuntime, configFile: string | undefined, content: string): Promise<ConfigResult> {
  if (configFile === undefined) return fail("this machine has no settings directory for this agent");
  const q = parse(content);
  if (!q) return fail("invalid request");
  try {
    if (q.action === "login") {
      if (typeof q.loginId === "string") return modelLogin(runtime, configFile, JSON.stringify({ loginId: q.loginId, ...(q.code === undefined ? {} : { code: q.code }) }));
      if (!validName(q.name) || !KINDS.includes(q.kind as ExtKind)) return fail("invalid name");
      const account = typeof q.account === "string" && ACCOUNT_RE.test(q.account) ? q.account : undefined;
      const spec = loginSpecFor(runtime, q.kind as ExtKind, q.name, account);
      if (typeof spec === "string") return fail(spec);
      if (runtime === "hermes" && q.kind === "channel" && q.name === "whatsapp") {
        const prep = await prepareHermesWhatsapp(configFile, q);
        if (prep !== undefined) return fail(prep);
        // WhatsApp ended the linked session ("logged out"): the wizard's "re-pair?" question is answered yes, only when asked for
        if (q.repair === true) spec.stdin = "n\ny\n";
      }
      const id = q.name.replace(/[^a-z0-9._-]/gi, "-").toLowerCase().replace(/^[^a-z0-9]+/, "x");
      return modelLogin(runtime, configFile, JSON.stringify({ provider: id }), () => spec);
    }
    const kind = q.kind as ExtKind;
    if (!KINDS.includes(kind)) return fail("invalid kind");
    const act = String(q.action);
    if (act === "grant" || act === "revoke") return await grant(runtime, configFile, kind, act, q);
    if (q.targets !== undefined && q.targets !== "" && runtime !== "hermes") return fail(`${runtime} does not have profiles: install once, then use grant/revoke to choose which agents may use it`);
    const tg = await targetsOf(runtime, configFile, q);
    if (typeof tg === "string") return fail(tg);
    const one = async (profile: string | undefined): Promise<ConfigResult> => {
      if (act === "install" || act === "add") return await install(runtime, configFile, kind, q, profile);
      if (!validName(q.name)) return fail("invalid name");
      const name = q.name;
      if (act === "setenv") return await setSecret(runtime, configFile, kind, name, q, profile);
      if (act === "remove" || act === "enable" || act === "disable") return await toggle(runtime, configFile, kind, act, name, profile);
      return fail("unknown action");
    };
    return tg.length === 1 && tg[0] === undefined ? await one(undefined) : await fanout(tg, one);
  } catch (e) {
    return fail(e instanceof Error ? e.message.slice(0, 120) : "error");
  }
}

async function secretOf(configFile: string, sealed: unknown): Promise<string | undefined> {
  if (typeof sealed !== "string") return undefined;
  const v = await openSealed(configFile, sealed);
  if (v.length < 4 || v.length > 300 || /[\x00-\x1f]/.test(v)) throw new Error("the credential does not look valid");
  return v;
}

async function setSecret(runtime: AgentRuntime, configFile: string, kind: ExtKind, name: string, q: Req, profile?: string): Promise<ConfigResult> {
  if (runtime !== "hermes") return fail(`${runtime} keeps credentials in its own sign-in; use login for ${name}`);
  const envName = typeof q.envName === "string" ? q.envName : kind === "channel" ? channelDef(name)?.hermesEnv : undefined;
  if (typeof envName !== "string" || !ENV_RE.test(envName) || ENV_DENY.test(envName)) return fail("invalid setting name");
  let value: string | undefined;
  try {
    value = await secretOf(configFile, q.sealed);
  } catch (e) {
    return fail(e instanceof Error && e.message.startsWith("the credential") ? e.message : "could not open the credential (sealed to another key?)");
  }
  if (value === undefined) return fail("credential missing");
  if (value.startsWith("-")) return fail("the credential must not start with a dash");
  // Hermes' own command stores it (in that profile); the value is hidden from any output we keep.
  const r = await cli("hermes", hp(profile, ["config", "set", envName, value]), configFile, 60_000, "");
  const t = tidy(r.out, value);
  return r.code === 0 ? ok(`${envName} saved for ${name} (restart the gateway for it to take effect)`) : fail(`could not save ${envName}: ${t || `exit ${String(r.code)}`}`);
}

async function toggle(runtime: AgentRuntime, configFile: string, kind: ExtKind, act: string, name: string, profile?: string): Promise<ConfigResult> {
  let cmd: string;
  let args: string[];
  if (kind === "channel") {
    if (runtime !== "openclaw" || act !== "remove") return fail("a channel can only be removed from OpenClaw here");
    if (!channelDef(name)) return fail("unknown channel");
    [cmd, args] = ["openclaw", ["channels", "remove", "--channel", name, "--delete"]];
  } else if (kind === "tool") {
    if (runtime !== "hermes" || (act !== "enable" && act !== "disable")) return fail("tool sets can be switched on or off for Hermes profiles; for OpenClaw use grant/revoke");
    [cmd, args] = ["hermes", hp(profile, ["tools", act, name])];
  } else if (runtime === "hermes") {
    [cmd, args] = ["hermes", hp(profile, kind === "mcp" ? (act === "remove" ? ["mcp", "remove", name] : []) : ["plugins", act, name])];
  } else if (runtime === "openclaw") {
    [cmd, args] = ["openclaw", kind === "mcp" ? (act === "remove" ? ["mcp", "remove", name] : []) : ["plugins", act === "remove" ? "uninstall" : act, name]];
    if (kind === "plugin" && act === "remove") args.push("--force");
  } else if (runtime === "claude") {
    [cmd, args] = ["claude", kind === "mcp" ? (act === "remove" ? ["mcp", "remove", name] : []) : ["plugin", act === "remove" ? "uninstall" : act, name]];
  } else {
    [cmd, args] = ["codex", kind === "mcp" ? (act === "remove" ? ["mcp", "remove", name] : []) : act === "remove" ? ["plugin", "remove", name] : []];
  }
  if (args.length === 0) return fail(`${act} is not available for ${kind} on ${runtime}`);
  const r = await cli(cmd, args, configFile, 120_000, "");
  const t = tidy(r.out);
  return r.code === 0 ? ok(`${name}: ${act} done${t ? ` - ${t}` : ""}`) : fail(`${act} failed: ${t || `exit ${String(r.code)}`}`);
}

async function install(runtime: AgentRuntime, configFile: string, kind: ExtKind, q: Req, profile?: string): Promise<ConfigResult> {
  if (kind === "channel") return addChannel(runtime, configFile, q, profile);
  if (kind === "mcp") return addMcp(runtime, configFile, q, profile);
  if (kind !== "plugin") return fail("only plugins, MCP servers and channels can be installed");
  const source = q.source;
  if (!validSource(source)) return fail("invalid source: use a catalog name, owner/repo, npm:<package> or an https link");
  let cmd: string;
  let args: string[];
  if (runtime === "hermes") {
    const known = (await listHermes(configFile, profile)).find((i) => i.kind === "plugin" && i.name === source);
    [cmd, args] = known?.source === "bundled" ? ["hermes", hp(profile, ["plugins", "enable", source])] : ["hermes", hp(profile, ["plugins", "install", "--enable", "--yes-deps", source])];
  } else if (runtime === "openclaw") {
    [cmd, args] = ["openclaw", ["plugins", "install", ...(q.accept === "true" ? ["--accept-capabilities"] : []), source]];
  } else if (runtime === "claude") {
    // a link or owner/repo is a marketplace; name@marketplace is a plugin
    [cmd, args] = source.includes("@") && !source.startsWith("git@") && !source.startsWith("https:") ? ["claude", ["plugin", "install", source]] : ["claude", ["plugin", "marketplace", "add", source]];
  } else {
    [cmd, args] = source.includes("@") && !source.startsWith("git@") && !source.startsWith("https:") ? ["codex", ["plugin", "add", source]] : ["codex", ["plugin", "marketplace", "add", source]];
  }
  const r = await cli(cmd, args, configFile, 300_000, "");
  const t = tidy(r.out);
  if (r.code !== 0) return fail(`install failed: ${t || `exit ${String(r.code)}`}`);
  const needs = runtime === "hermes" ? envHints(cleanOut(r.out)) : [];
  return ok(`${source} installed${t ? ` - ${t}` : ""}`, { needsEnv: needs });
}

async function addMcp(runtime: AgentRuntime, configFile: string, q: Req, profile?: string): Promise<ConfigResult> {
  if (!validName(q.name) || q.name.includes("/") || q.name.includes("@")) return fail("invalid server name");
  const name = q.name;
  const url = typeof q.url === "string" && q.url !== "" ? q.url : undefined;
  const command = typeof q.command === "string" && q.command !== "" ? q.command : undefined;
  if ((url === undefined) === (command === undefined)) return fail("give either a web address or a command");
  if (url !== undefined && !/^https?:\/\/[^\s"'`$;&|<>\\]{3,300}$/.test(url)) return fail("invalid web address");
  if (command !== undefined && !/^[A-Za-z0-9][\w./:@+-]{0,120}$/.test(command)) return fail("invalid command");
  const args = typeof q.args === "string" && q.args.trim() !== "" ? q.args.trim().split(/\s+/) : [];
  if (args.length > 20 || args.some((a) => a.length > 200 || /[\x00-\x1f]/.test(a))) return fail("invalid arguments");
  const oauth = q.auth === "oauth";
  let cmd: string;
  let argv: string[];
  if (runtime === "hermes") {
    [cmd, argv] = ["hermes", hp(profile, ["mcp", "add", name, ...(url ? ["--url", url, ...(oauth ? ["--auth", "oauth"] : [])] : ["--command", command!, ...(args.length ? ["--args", ...args] : [])])])];
  } else if (runtime === "openclaw") {
    [cmd, argv] = ["openclaw", ["mcp", "add", name, ...(url ? ["--url", url, ...(oauth ? ["--auth", "oauth"] : [])] : ["--command", command!, ...args.flatMap((a) => ["--arg", a])])]];
  } else if (runtime === "claude") {
    [cmd, argv] = ["claude", ["mcp", "add", ...(url ? ["--transport", "http", name, url] : [name, "--", command!, ...args])]];
  } else {
    [cmd, argv] = ["codex", ["mcp", "add", name, ...(url ? ["--url", url] : ["--", command!, ...args])]];
  }
  const r = await cli(cmd, argv, configFile, 120_000, "");
  const t = tidy(r.out);
  return r.code === 0 ? ok(`MCP server ${name} added${t ? ` - ${t}` : ""}${oauth ? "; sign in next" : ""}`) : fail(`could not add it: ${t || `exit ${String(r.code)}`}`);
}

async function addChannel(runtime: AgentRuntime, configFile: string, q: Req, profile?: string): Promise<ConfigResult> {
  const c = typeof q.name === "string" ? channelDef(q.name) : undefined;
  if (!c) return fail("unknown channel");
  const account = typeof q.account === "string" && q.account !== "" ? q.account : undefined;
  if (account !== undefined && !ACCOUNT_RE.test(account)) return fail("invalid account name");
  if (c.auth === "qr") return fail("this channel signs in with a QR code: use the sign-in button");
  if (runtime === "hermes") {
    if (!c.hermesEnv) return fail(`${c.label} cannot be set up for Hermes from here`);
    return setSecret(runtime, configFile, "channel", c.id, q, profile);
  }
  if (runtime !== "openclaw") return fail(`${runtime} has no chat channels`);
  let token: string | undefined;
  try {
    token = await secretOf(configFile, q.sealed);
  } catch {
    return fail("could not open the credential (sealed to another key?)");
  }
  if (token === undefined) return fail("credential missing");
  const r = await cli("openclaw", ["channels", "add", "--channel", c.id, ...(account ? ["--account", account] : []), "--token", token], configFile, 120_000, "");
  const t = tidy(r.out, token);
  return r.code === 0 ? ok(`${c.label} connected${account ? ` (${account})` : ""}${t ? ` - ${t}` : ""}`) : fail(`could not connect ${c.label}: ${t || `exit ${String(r.code)}`}`);
}

// ---- OpenClaw: which agents may use a plugin's tools ------------------------------------------

/**
 * OpenClaw installs a plugin once for the whole gateway; what each agent may call is its own tool
 * allow-list (agents.entries.<id>.tools.alsoAllow). grant/revoke adds or removes the plugin there
 * for the chosen agents ("*" = all of them).
 */
async function grant(runtime: AgentRuntime, configFile: string, kind: ExtKind, act: string, q: Req): Promise<ConfigResult> {
  if (runtime !== "openclaw") return fail("grant and revoke apply to OpenClaw agents; Hermes uses profiles");
  if (kind !== "plugin" && kind !== "tool") return fail("only a plugin or a tool name can be granted");
  if (!validName(q.name) || q.name.includes("@") || q.name.includes("/")) return fail("invalid name");
  if (typeof q.targets !== "string" || q.targets === "") return fail("choose the agents (or all of them)");
  const tg = await targetsOf(runtime, configFile, q);
  if (typeof tg === "string") return fail(tg);
  const name = q.name;
  const before = await readFile(configFile, "utf8");
  const doc = rec(JSON.parse(before.replace(/^\uFEFF/, "")));
  const entries = rec(rec(doc.agents).entries);
  const done: string[] = [];
  for (const id of tg) {
    if (id === undefined) continue;
    const entry = rec(entries[id]);
    const tools = rec(entry.tools);
    const list = Array.isArray(tools.alsoAllow) ? (tools.alsoAllow as unknown[]).filter((x): x is string => typeof x === "string") : [];
    const has = list.includes(name);
    if (act === "grant" && !has) list.push(name);
    else if (act === "revoke" && has) list.splice(list.indexOf(name), 1);
    else continue;
    entries[id] = { ...entry, tools: { ...tools, alsoAllow: list } };
    done.push(id);
  }
  if (done.length === 0) return ok("no change");
  (rec(doc.agents) as Record<string, unknown>).entries = entries;
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  JSON.parse(text);
  const st = await stat(configFile);
  await writeFile(`${configFile}.superlink-bak`, before, { mode: 0o600 });
  const tmp = `${configFile}.superlink-tmp`;
  await writeFile(tmp, text, { mode: st.mode & 0o777 });
  await chown(tmp, st.uid, st.gid).catch(() => undefined);
  await rename(tmp, configFile);
  return ok(`${name}: ${act === "grant" ? "allowed for" : "removed from"} ${done.join(", ")}`);
}
