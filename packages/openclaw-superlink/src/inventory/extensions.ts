import { constants } from "node:fs";
import { open, readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentRuntime } from "../hub-client/types.js";
import { redactSecrets, type ConfigResult } from "./agentconfig.js";
import { publicHttpsUrlAllowed } from "./netguard.js";
import { asOwner, clean, inPty, modelLogin, openSealed, run, tidy, type LoginSpec } from "./secrets.js";
import { assertRegularFile, backupRegularFile, replaceRegularFile } from "./dirlock.js";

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
  /** approve: the waiting request (Hermes request id, OpenClaw pairing code). */
  ref?: unknown;
  scope?: unknown;
  fresh?: unknown;
  code?: unknown;
  clientId?: unknown;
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
  /** Hermes: the .env variable that holds the token. Present and non-empty means connected. */
  hermesEnv?: string;
  /** Hermes: a flag such as WHATSAPP_ENABLED. Connected when the value is true. */
  hermesFlag?: string;
  /** Hermes: optional .env variable shown as the current mode. */
  hermesMode?: string;
  /** Hermes: comma-separated user ids allowed to talk to the bot. `*` means everyone. */
  hermesAllow?: string;
  /** Hermes: a flag that opens the bot to everyone even when the list is empty. */
  hermesAllowAll?: string;
}
/** One catalog of chat channels. Add a row here to offer another channel; connection state is read from the machine, not stored in this list. */
const CHANNELS: readonly ChannelDef[] = [
  { id: "whatsapp", label: "WhatsApp", auth: "qr", hint: "Scan the QR code from WhatsApp > Linked devices.", hermesFlag: "WHATSAPP_ENABLED", hermesMode: "WHATSAPP_MODE", hermesAllow: "WHATSAPP_ALLOWED_USERS" },
  { id: "telegram", label: "Telegram", auth: "token", hint: "Bot token from @BotFather.", hermesEnv: "TELEGRAM_BOT_TOKEN", hermesAllow: "TELEGRAM_ALLOWED_USERS", hermesAllowAll: "TELEGRAM_ALLOW_ALL_USERS" },
  { id: "discord", label: "Discord", auth: "token", hint: "Bot token from the Discord developer portal.", hermesEnv: "DISCORD_BOT_TOKEN", hermesAllow: "DISCORD_ALLOWED_USERS", hermesAllowAll: "DISCORD_ALLOW_ALL_USERS" },
  { id: "slack", label: "Slack", auth: "token", hint: "Bot token (xoxb-...) from your Slack app.", hermesEnv: "SLACK_BOT_TOKEN", hermesAllow: "SLACK_ALLOWED_USERS", hermesAllowAll: "SLACK_ALLOW_ALL_USERS" },
  { id: "signal", label: "Signal", auth: "qr", hint: "Link the device by scanning the QR code in Signal." },
  { id: "matrix", label: "Matrix", auth: "token", hint: "Access token of the bot account." },
  { id: "mattermost", label: "Mattermost", auth: "token", hint: "Bot access token." },
  { id: "line", label: "LINE", auth: "token", hint: "Channel access token." },
  { id: "msteams", label: "Microsoft Teams", auth: "token", hint: "App password of the bot registration." },
  { id: "googlechat", label: "Google Chat", auth: "token", hint: "Service account credentials." },
];
const channelDef = (id: string): ChannelDef | undefined => CHANNELS.find((c) => c.id === id);

// ---- helpers --------------------------------------------------------------------------------

// Each hermes start reads a lot of files. Measured on the Docker container: three at once took 28 s, one after
// another 13 s, so the quick read-only calls take turns. Long jobs (installs, logins) are not held in the line.
let hermesTurn: Promise<unknown> = Promise.resolve();
async function cli(cmd: string, args: string[], configFile: string, timeoutMs = 120_000, stdin?: string): Promise<{ code: number; out: string }> {
  const go = async () => {
    const as = await asOwner(configFile);
    return run(cmd, args, { timeoutMs, as, maxOut: 600_000, ...(stdin === undefined ? {} : { stdin }) });
  };
  if (cmd !== "hermes" || timeoutMs > 60_000) return go();
  const mine = hermesTurn.then(go, go);
  hermesTurn = mine.catch(() => undefined);
  return mine;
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
  /** Live connection text. For a channel this is not the sign-in method; that stays in status. */
  detail?: string;
  /** User ids allowed to message this channel. Not a secret. Empty means nobody is listed. */
  allow?: string[];
  /** Hermes: people and chats the bot has already seen on this channel (pairing store and channel directory). Not secrets. */
  detected?: Detected;
  /** An MCP server already has a saved token. Survives a dashboard reload. */
  signedIn?: boolean;
}
export interface Detected {
  /** People who asked to talk to the bot or were approved: waiting = pairing code not yet approved. */
  accounts: { id: string; name: string; state: "waiting" | "approved"; /** Waiting only: what "approve" needs (Hermes request id, OpenClaw pairing code). */ ref?: string; account?: string; since?: string; /** Approved only: where the permission lives, so the right thing is removed. */ src?: "pairing" | "allowlist" }[];
  /** Groups, channels and direct chats Hermes has seen. */
  chats: { id: string; name: string; type: string; /** True when the group is on the bot's allow list (so it can be removed). */ allowed?: boolean }[];
}
const DETECT_MAX = 50;
/** A Hermes request id (16 hex) or an OpenClaw pairing code (letters and digits). */
const PAIR_REF = /^[A-Za-z0-9]{4,32}$/;
/** OpenClaw: `openclaw pairing list --channel X --json` -> people waiting for approval. */
export function openclawPending(json: unknown): Detected {
  const accounts: Detected["accounts"] = [];
  for (const e of asArray(rec(json).requests)) {
    const r = rec(e);
    const meta = rec(r.meta);
    const code = dstr(r.code, 32);
    const id = dstr(meta.senderId ?? r.id, 64);
    if (!id || !PAIR_REF.test(code)) continue;
    const name = dstr(meta.username ?? meta.name ?? meta.displayName ?? meta.firstName);
    const account = dstr(meta.accountId, 64);
    accounts.push({ id, name, state: "waiting", ref: code, ...(account ? { account } : {}), ...(typeof r.createdAt === "string" ? { since: dstr(r.createdAt, 40) } : {}) });
  }
  return { accounts: accounts.slice(0, DETECT_MAX), chats: [] };
}
/** Who OpenClaw lets in and which groups it answers in: the config's allow lists plus approved pairings. */
export function openclawAccess(cfg: unknown, stored: { account: string; entry: string }[]): Detected {
  const c = rec(cfg);
  const accounts: Detected["accounts"] = [];
  const seen = new Set<string>();
  const add = (raw: unknown, src: "pairing" | "allowlist", account?: string) => {
    const id = dstr(raw, 64).replace(/^(telegram|tg):/i, "");
    if (!id || id === "*" || seen.has(id)) return;
    seen.add(id);
    accounts.push({ id, name: "", state: "approved", src, ...(account && account !== "default" ? { account } : {}) });
  };
  for (const x of stored) add(x.entry, "pairing", x.account);
  for (const x of asArray(c.allowFrom)) add(x, "allowlist");
  for (const [a, v] of Object.entries(rec(c.accounts))) for (const x of asArray(rec(v).allowFrom)) add(x, "allowlist", a);
  const chats: Detected["chats"] = [];
  const seenChat = new Set<string>();
  const groups = (m: unknown) => { for (const id0 of Object.keys(rec(m))) { const id = dstr(id0, 120); if (id && id !== "*" && !seenChat.has(id)) { seenChat.add(id); chats.push({ id, name: id, type: "group", allowed: true }); } } };
  groups(c.groups);
  for (const v of Object.values(rec(c.accounts))) groups(rec(v).groups);
  return { accounts: accounts.slice(0, DETECT_MAX), chats: chats.slice(0, DETECT_MAX) };
}
/** OpenClaw keeps pairing approvals in its state database; node:sqlite reads it without any extra tool. */
async function openclawDb(configFile: string, write: boolean): Promise<{ prepare(sql: string): { all(...a: unknown[]): unknown[]; run(...a: unknown[]): { changes: number | bigint } }; close(): void } | undefined> {
  try {
    const mod = (await import("node:" + "sqlite")) as { DatabaseSync: new (f: string, o?: { readOnly?: boolean }) => never };
    return new mod.DatabaseSync(join(dirname(configFile), "state", "openclaw.sqlite"), write ? {} : { readOnly: true });
  } catch {
    return undefined;
  }
}
async function openclawStoredAllow(configFile: string): Promise<{ channel: string; account: string; entry: string }[]> {
  const db = await openclawDb(configFile, false);
  if (!db) return [];
  try {
    return (db.prepare("select channel_key, account_id, entry from channel_pairing_allow_entries order by sort_order limit 500").all() as Record<string, unknown>[]).map((r) => ({ channel: String(r.channel_key), account: String(r.account_id), entry: String(r.entry) }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}
const dstr = (v: unknown, n = 80): string => (typeof v === "string" || typeof v === "number" ? String(v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n) : "");
/** Reads Hermes' pairing store and channel directory (already-parsed JSON) for one platform. */
const PAIRING_TTL_S = 3600;
/** The Hermes setting that lists the groups a bot answers in, where a platform has one. */
const HERMES_CHAT_ENV: Record<string, string> = { telegram: "TELEGRAM_GROUP_ALLOWED_CHATS", discord: "DISCORD_ALLOWED_CHANNELS" };
export function hermesDetected(platform: string, files: { pending?: unknown; approved?: unknown; directory?: unknown; now?: number; allowedUsers?: string[]; allowedChats?: string[] }): Detected {
  const now = files.now ?? Date.now() / 1000;
  const accounts: Detected["accounts"] = [];
  const seen = new Set<string>();
  const people = (src: unknown, state: "waiting" | "approved") => {
    for (const [key, v] of Object.entries(rec(src))) {
      const r = rec(v);
      const id = dstr(state === "waiting" ? r.user_id : key, 64);
      if (!id || seen.has(id)) continue;
      const created = typeof r.created_at === "number" ? r.created_at : undefined;
      if (state === "waiting" && created !== undefined && now - created > PAIRING_TTL_S) continue; // the code has expired
      seen.add(id);
      accounts.push({ id, name: dstr(r.user_name), state, ...(state === "waiting" && PAIR_REF.test(key) ? { ref: key.toLowerCase() } : {}), ...(created !== undefined && state === "waiting" ? { since: new Date(created * 1000).toISOString() } : {}) });
    }
  };
  people(files.pending, "waiting");
  people(files.approved, "approved");
  for (const a of accounts) if (a.state === "approved") a.src = "pairing";
  for (const u of files.allowedUsers ?? []) {
    const id = dstr(u, 64);
    if (id && id !== "*" && !seen.has(id)) { seen.add(id); accounts.push({ id, name: "", state: "approved", src: "allowlist" }); }
  }
  const chats: Detected["chats"] = [];
  const allowedChats = new Set((files.allowedChats ?? []).filter((x) => x && x !== "*"));
  const seenChat = new Set<string>();
  for (const e of asArray(rec(rec(files.directory).platforms)[platform])) {
    const r = rec(e);
    const id = dstr(r.id, 120);
    if (id && !seenChat.has(id)) { seenChat.add(id); chats.push({ id, name: dstr(r.name) || id, type: dstr(r.type, 20) || "chat", ...(allowedChats.has(id) ? { allowed: true } : {}) }); }
  }
  for (const id of allowedChats) if (!seenChat.has(id)) chats.push({ id, name: id, type: "group", allowed: true });
  return { accounts: accounts.slice(0, DETECT_MAX), chats: chats.slice(0, DETECT_MAX) };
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

/** Model named in a Hermes config.yaml (`model:` block, `default:` or `model:` key); "—" when none is set. */
export function hermesModelOf(yaml: string): string {
  const m = /^model:[ \t]*\n((?:[ \t]+.*\n?|[ \t]*\n)*)/m.exec(yaml.replace(/\r/g, ""));
  if (m) {
    const k = /^[ \t]+(?:default|model):[ \t]*["']?([^"'#\n]+?)["']?[ \t]*(?:#.*)?$/m.exec(m[1]!);
    if (k) return k[1]!.trim();
  }
  const flat = /^model:[ \t]*["']?([^"'#\n]+?)["']?[ \t]*(?:#.*)?$/m.exec(yaml.replace(/\r/g, ""));
  return flat ? flat[1]!.trim() : "—";
}

async function hermesProfilesDirect(configFile: string): Promise<Target[] | undefined> {
  try {
    const home = dirname(configFile);
    const res: Target[] = [{ id: "default", label: hermesModelOf(await readFile(configFile, "utf8").catch(() => "")) }];
    const names = (await readdir(join(home, "profiles"), { withFileTypes: true }).catch(() => []))
      .filter((d) => d.isDirectory() && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(d.name))
      .map((d) => d.name)
      .sort();
    for (const id of names) {
      res.push({ id, label: hermesModelOf(await readFile(join(home, "profiles", id, "config.yaml"), "utf8").catch(() => "")) });
    }
    return res;
  } catch {
    return undefined;
  }
}

async function listTargets(runtime: AgentRuntime, configFile: string): Promise<Target[]> {
  if (runtime === "hermes") {
    // Starting the hermes CLI costs seconds; the profiles are plain folders, so read them directly and
    // only fall back to the CLI if the layout is not what we expect.
    const direct = await hermesProfilesDirect(configFile);
    if (direct) return direct;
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
  const home = dirname(configFile);
  const [p, m, local] = await Promise.all([
    cli("hermes", hp(profile, ["plugins", "list", "--json"]), configFile, 60_000),
    cli("hermes", hp(profile, ["mcp", "list", "--json"]), configFile, 60_000),
    hermesMcpLocal(home, configFile),
  ]);
  const items: Item[] = [];
  for (const e of asArray(jsonOf(p.out), "plugins")) {
    const r = rec(e);
    if (typeof r.name === "string") items.push({ kind: "plugin", name: r.name, ...(short(r.version, 40) ? { version: short(r.version, 40)! } : {}), enabled: r.status === "enabled", status: String(r.status ?? ""), ...(short(r.source, 60) ? { source: short(r.source, 60)! } : {}), ...(short(r.description) ? { description: short(r.description)! } : {}) });
  }
  items.push(...markHermesMcpSignIn(hermesMcpItems(m.out), local.signed, local.detail));
  return items;
}

/** Local MCP facts. Token values are never copied; Hermes does not store an account email. */
async function hermesMcpLocal(home: string, configFile: string): Promise<{ signed: Set<string>; detail: Map<string, string> }> {
  const signed = new Set<string>();
  const detail = new Map<string, string>();
  let files: string[] = [];
  try {
    files = await readdir(join(home, "mcp-tokens"));
  } catch {
    /* none yet */
  }
  await Promise.all(files.map(async (file) => {
    const m = /^([A-Za-z0-9][A-Za-z0-9_-]*)\.json$/.exec(file);
    if (!m?.[1]) return;
    let raw = "";
    try {
      raw = await readFile(join(home, "mcp-tokens", file), "utf8");
    } catch {
      return;
    }
    const sum = hermesMcpTokenSummary(raw);
    if (!sum.signedIn) return;
    signed.add(m[1]);
    detail.set(m[1], ["OAuth", sum.expires ? `berlaku sampai ${sum.expires}` : "", sum.scope ? `cakupan ${sum.scope}` : "", "nama akun tidak disimpan di mesin"].filter(Boolean).join(" · "));
  }));
  let cfg = "";
  try {
    cfg = await readFile(configFile, "utf8");
  } catch {
    /* unreadable */
  }
  for (const name of hermesMcpHeaderAuth(cfg)) {
    signed.add(name);
    detail.set(name, "token akses tersimpan · nilai tidak ditampilkan");
  }
  for (const name of hermesMcpOauthNames(cfg)) if (!detail.has(name)) detail.set(name, "OAuth dipilih · token belum ada");
  return { signed, detail };
}

/** Public fields of one OAuth token file. The access token itself is ignored. */
export function hermesMcpTokenSummary(raw: string): { signedIn: boolean; expires?: string; scope?: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { signedIn: false };
  }
  const r = rec(doc);
  const signedIn = typeof r.access_token === "string" && r.access_token.length > 0;
  const exp = typeof r.expires_at === "number" ? r.expires_at : undefined;
  const expires = exp !== undefined && exp > 1_000_000_000 && exp < 10_000_000_000 ? new Date(exp * 1000).toISOString().slice(0, 16).replace("T", " ") : undefined;
  const scope = typeof r.scope === "string" && /^[A-Za-z0-9:_ ,.+-]{1,80}$/.test(r.scope) ? r.scope : undefined;
  return { signedIn, ...(expires ? { expires } : {}), ...(scope ? { scope } : {}) };
}

/** Servers declared with `auth: oauth`. Values of other keys are ignored. */
export function hermesMcpOauthNames(yaml: string): string[] {
  const names: string[] = [];
  let inMcp = false;
  let name = "";
  for (const line of yaml.split("\n")) {
    if (/^mcp_servers:\s*$/.test(line)) { inMcp = true; name = ""; continue; }
    if (inMcp && /^[A-Za-z]/.test(line)) break;
    if (!inMcp) continue;
    const server = /^ {2}([A-Za-z0-9][A-Za-z0-9_-]*):\s*$/.exec(line);
    if (server?.[1]) { name = server[1]; continue; }
    if (name && /^ {4}auth:\s*oauth\s*$/.test(line)) names.push(name);
  }
  return names;
}

/** The linked WhatsApp account in creds.json. Keys and signatures are ignored. */
export function whatsappPublicIdentity(raw: string): { phone?: string; name?: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return {};
  }
  const me = rec(rec(doc).me);
  const id = typeof me.id === "string" ? me.id : "";
  const digits = /^(\d{8,15})/.exec(id)?.[1];
  const name = typeof me.name === "string" ? me.name.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40) : "";
  return { ...(digits ? { phone: `+${digits}` } : {}), ...(name ? { name } : {}) };
}

/** Who may message the bot. The ids themselves are included so they can be reviewed and edited. */
export function audienceNote(allowed: string | undefined, openAll = false): string {
  const ids = (allowed ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (openAll || ids.includes("*")) return "terbuka untuk semua orang, kurang aman";
  if (ids.length === 0) return "belum ada id yang diizinkan";
  const shown = ids.slice(0, 12).join(", ");
  return ids.length > 12 ? `diizinkan: ${shown}, dan ${ids.length - 12} lainnya` : `diizinkan: ${shown}`;
}

const ALLOW_WA = /^(\*|\d{6,15}(,\d{6,15}){0,49})$/;
const ALLOW_ID = /^(\*|[A-Za-z0-9_]{1,64}(,[A-Za-z0-9_]{1,64}){0,49})$/;

/** A replacement allow list. Empty clears it. `*` opens the bot to everyone. */
export function allowListOk(channelId: string, value: string): boolean {
  if (value === "") return true;
  return (channelId === "whatsapp" ? ALLOW_WA : ALLOW_ID).test(value);
}

/** Rows from `hermes mcp list --json`. A table or an empty-list message contributes nothing. */
export function hermesMcpItems(raw: string): Item[] {
  const rows = asArray(jsonOf(raw));
  const items: Item[] = [];
  for (const e of rows) {
    const r = rec(e);
    if (typeof r.name !== "string" || !NAME_RE.test(r.name)) continue;
    const enabled = r.enabled === true;
    const target = short(r.target ?? r.url ?? r.transport, 160);
    items.push({ kind: "mcp", name: r.name, enabled, status: enabled ? "aktif" : "nonaktif", ...(target ? { description: target } : {}) });
  }
  return items;
}

/** Servers whose config has a headers block. Values are not returned. */
export function hermesMcpHeaderAuth(yaml: string): string[] {
  const names: string[] = [];
  let inMcp = false;
  let name = "";
  for (const line of yaml.split("\n")) {
    if (/^mcp_servers:\s*$/.test(line)) { inMcp = true; name = ""; continue; }
    if (inMcp && /^[A-Za-z]/.test(line)) break;
    if (!inMcp) continue;
    const server = /^ {2}([A-Za-z0-9][A-Za-z0-9_-]*):\s*$/.exec(line);
    if (server?.[1]) { name = server[1]; continue; }
    if (name && /^ {4}headers:\s*$/.test(line)) names.push(name);
  }
  return names;
}

/** Marks servers that already have a saved login. Status stays aktif/nonaktif; signedIn is separate. */
export function markHermesMcpSignIn(items: Item[], signedIn: ReadonlySet<string>, details?: ReadonlyMap<string, string>): Item[] {
  return items.map((item) => {
    if (item.kind !== "mcp") return item;
    const detail = details?.get(item.name);
    return { ...item, signedIn: signedIn.has(item.name), ...(detail ? { detail } : {}) };
  });
}

/**
 * Answers `hermes mcp add` reads from stdin, in the order that command asks.
 * A URL without OAuth is asked whether it needs a token (no: the form did not give one).
 * An existing name is asked to overwrite. The last yes enables every discovered tool,
 * or saves a server whose probe failed so it still shows up as nonaktif.
 */
export function hermesMcpAddStdin(opts: { url: boolean; oauth: boolean; exists: boolean }): string {
  const lines: string[] = [];
  if (opts.exists) lines.push("y");
  if (opts.url && opts.oauth) lines.push("y", "y");
  else if (opts.url) lines.push("n", "y");
  else lines.push("y");
  return `${lines.join("\n")}\n`;
}

const MCP_SECRET_QUERY = /(?:^|[?&])(?:api_?key|token|secret|password|access_token|authorization)=/i

/** An MCP web address the machine may store: https only, and no credential in the userinfo or the query. */
export function mcpUrlAllowed(raw: string): boolean {
  if (typeof raw !== "string" || raw.length < 12 || raw.length > 300 || /[\s"'`$;&|<>\\]/.test(raw)) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (!publicHttpsUrlAllowed(raw)) return false;
  return !MCP_SECRET_QUERY.test(u.search);
}

/**
 * Hermes `mcp login` returns exit 0 even when the person never approved.
 * Only an explicit authentication line counts. A failure line never does.
 */
export function hermesMcpLoginDone(out: string, _code: number): boolean {
  const text = out.replace(/\x1b\[[0-9;]*m/g, "");
  if (/authentication failed|did not complete|not configured for oauth|no oauth token was obtained|no registration endpoint/i.test(text)) return false;
  return /authenticated/i.test(text);
}

/** A short explanation when the server cannot register an OAuth app by itself. */
export function hermesMcpLoginFailure(out: string): string | undefined {
  if (/no registration endpoint|configure oauth\.client_id/i.test(out)) {
    return "Server ini tidak mendaftarkan aplikasi OAuth sendiri. Buka Pengaturan, simpan token akses, atau isi client ID dan client secret dari OAuth App yang Anda buat, lalu login lagi.";
  }
  return undefined;
}

const MCP_CRED_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Config keys for one MCP credential. The name is a single path segment, so it cannot escape mcp_servers. */
export function hermesMcpCredentialKeys(name: string, mode: string): Array<{ key: string; source: "token" | "id" | "secret" | "oauth" }> | undefined {
  if (!MCP_CRED_NAME.test(name)) return undefined;
  const base = `mcp_servers.${name}`;
  if (mode === "token") return [{ key: `${base}.headers.Authorization`, source: "token" }];
  if (mode === "oauth") return [{ key: `${base}.auth`, source: "oauth" }, { key: `${base}.oauth.client_id`, source: "id" }, { key: `${base}.oauth.client_secret`, source: "secret" }];
  return undefined;
}

/** True when Hermes exited without writing the server. Its add command still returns exit 0 after cancelling. */
export function hermesMcpNotSaved(out: string): boolean {
  const text = out.replace(/\x1b\[[0-9;]*m/g, "");
  if (/server not saved/i.test(text) || /^\s*Cancelled\./im.test(text)) return true;
  return !/Saved '[^']+' to /i.test(text);
}

const TRUE_ENV = /^(1|true|yes|on)$/i;

function envMap(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of text.split("\n")) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(l.trim());
    if (!m || m[1] === undefined) continue;
    out[m[1]] = (m[2] ?? "").replace(/^(["'])(.*)\1$/, "$2").trim();
  }
  return out;
}

/** Hermes channels from the catalog, with connection state read from the machine's .env. Token values are not copied. */
export function hermesChannelItems(envText: string, facts?: { whatsapp?: { phone?: string; name?: string }; detected?: Record<string, Detected> }): Item[] {
  const env = envMap(envText);
  const items: Item[] = [];
  for (const c of CHANNELS) {
    if (c.hermesFlag === undefined && c.hermesEnv === undefined) continue;
    const enabled = c.hermesFlag !== undefined ? TRUE_ENV.test(env[c.hermesFlag] ?? "") : (env[c.hermesEnv ?? ""] ?? "") !== "";
    const mode = c.hermesMode !== undefined ? (env[c.hermesMode] ?? "") : "";
    let detail = !enabled ? "belum tersambung" : mode !== "" ? `tersambung · ${mode}` : c.hermesEnv !== undefined ? "tersambung · token tersimpan, nama bot tidak disimpan di mesin" : "tersambung";
    const allow = c.hermesAllow === undefined ? undefined : (env[c.hermesAllow] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const openAll = c.hermesAllowAll !== undefined && TRUE_ENV.test(env[c.hermesAllowAll] ?? "");
    if (enabled && c.id === "whatsapp") {
      const bits = ["tersambung", mode, facts?.whatsapp?.name, facts?.whatsapp?.phone, env.WHATSAPP_ALLOWED_USERS !== undefined || openAll ? audienceNote(env.WHATSAPP_ALLOWED_USERS, openAll) : ""].filter(Boolean);
      detail = bits.join(" · ");
    } else if (enabled && allow !== undefined) {
      detail = [detail, audienceNote(allow.join(","), openAll)].filter(Boolean).join(" · ");
    }
    items.push({ kind: "channel", name: c.id, enabled, status: c.auth, description: `${c.label}: ${c.hint}`, detail, ...(allow ? { allow } : {}), ...(enabled && facts?.detected?.[c.id] ? { detected: facts.detected[c.id] } : {}) });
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
  const [p, m] = await Promise.all([
    cli("openclaw", ["plugins", "list", "--json"], configFile, 90_000),
    cli("openclaw", ["mcp", "list", "--json"], configFile, 60_000),
  ]);
  const items: Item[] = [];
  for (const e of asArray(jsonOf(p.out), "plugins")) {
    const r = rec(e);
    const id = typeof r.id === "string" ? r.id : undefined;
    if (id) items.push({ kind: "plugin", name: id, ...(short(r.version, 40) ? { version: short(r.version, 40)! } : {}), enabled: r.enabled === true, ...(short(r.status, 40) ? { status: short(r.status, 40)! } : {}), ...(short(r.source, 80) ? { source: short(r.source, 80)! } : {}), ...(short(r.description ?? r.name) ? { description: short(r.description ?? r.name)! } : {}) });
  }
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
  const [p, mcli] = await Promise.all([
    cli("claude", ["plugin", "list", "--json", ...(avail ? ["--available"] : [])], configFile, 90_000),
    cli("claude", ["mcp", "list"], configFile, 90_000),
  ]);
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
  for (const ln of cleanOut(mcli.out).split("\n")) {
    const mm = /^([A-Za-z0-9][\w.-]{0,63}):\s+(.+?)(?:\s+-\s+(.*))?$/.exec(ln.trim());
    if (mm) items.push({ kind: "mcp", name: mm[1]!, description: short(mm[2], 160)!, ...(mm[3] ? { status: short(mm[3], 40)! } : {}) });
  }
  return { items, available };
}

async function listCodex(configFile: string): Promise<Item[]> {
  const [p, m] = await Promise.all([
    cli("codex", ["plugin", "list"], configFile, 60_000),
    cli("codex", ["mcp", "list", "--json"], configFile, 60_000),
  ]);
  const items: Item[] = [];
  for (const ln of cleanOut(p.out).split("\n")) {
    const mm = /^([A-Za-z0-9][\w.-]*@[\w.-]+)\s+(installed(?:, (?:enabled|disabled))?|available|[\w ,-]+?)\s{2,}(\S+)\s+(.*)$/.exec(ln.trim());
    if (mm && /installed/.test(mm[2]!)) items.push({ kind: "plugin", name: mm[1]!, version: mm[3]!, enabled: /enabled/.test(mm[2]!), source: short(mm[4], 80)! });
  }
  for (const e of asArray(jsonOf(m.out))) {
    const r = rec(e);
    const tr = rec(r.transport);
    if (typeof r.name === "string") items.push({ kind: "mcp", name: r.name, enabled: r.enabled !== false, description: short(tr.url ?? tr.command, 160)! });
  }
  return items;
}

async function channelItems(runtime: AgentRuntime, configFile: string): Promise<Item[]> {
  if (runtime === "hermes") {
    const home = dirname(configFile);
    const json = async (...parts: string[]): Promise<unknown> => {
      try { return JSON.parse((await readFile(join(home, ...parts), "utf8")).replace(/^\uFEFF/, "")); } catch { return undefined; }
    };
    const [text, creds, directory] = await Promise.all([
      readFile(hermesEnvFile(configFile), "utf8").catch(() => ""),
      readFile(join(home, "whatsapp", "session", "creds.json"), "utf8").catch(() => ""),
      json("channel_directory.json"),
    ]);
    const detected: Record<string, Detected> = {};
    for (const c of CHANNELS) {
      if (c.hermesAllow === undefined) continue;
      const [pending, approved] = await Promise.all(
        [`${c.id}-pending.json`, `${c.id}-approved.json`].map(async (f) => (await json("platforms", "pairing", f)) ?? (await json("pairing", f))),
      );
      const env = envMap(text);
      const list = (n: string | undefined): string[] => (n === undefined ? [] : (env[n] ?? "").split(",").map((x) => x.trim()).filter(Boolean));
      detected[c.id] = hermesDetected(c.id, { pending, approved, directory, allowedUsers: list(c.hermesAllow), allowedChats: list(HERMES_CHAT_ENV[c.id]) });
    }
    return hermesChannelItems(text, { whatsapp: whatsappPublicIdentity(creds), detected });
  }
  if (runtime !== "openclaw") return [];
  const set = new Set<string>();
  // The channel list, the whole channel config and the approvals table are independent reads: fetch them together.
  const [listed, allCfg, stored] = await Promise.all([
    cli("openclaw", ["channels", "list", "--json"], configFile, 60_000),
    cli("openclaw", ["config", "get", "channels", "--json"], configFile, 30_000),
    openclawStoredAllow(configFile),
  ]);
  const j = rec(jsonOf(listed.out));
  const cfgAll = rec(jsonOf(allCfg.out));
  for (const k of Object.keys(rec(j.chat))) set.add(k);
  const pending: Record<string, Detected> = {};
  await Promise.all(CHANNELS.filter((c) => set.has(c.id)).map(async (c) => {
    const r = await cli("openclaw", ["pairing", "list", "--channel", c.id, "--json"], configFile, 30_000);
    if (r.code !== 0) return;
    const d = openclawPending(jsonOf(r.out));
    const access = openclawAccess(cfgAll[c.id], stored.filter((x) => x.channel === c.id));
    pending[c.id] = { accounts: [...d.accounts, ...access.accounts].slice(0, DETECT_MAX), chats: access.chats };
  }));
  return CHANNELS.map((c) => ({
    kind: "channel" as const,
    name: c.id,
    enabled: set.has(c.id),
    status: c.auth,
    description: `${c.label}: ${c.hint}`,
    detail: set.has(c.id) ? "tersambung" : "belum tersambung",
    ...(pending[c.id] ? { detected: pending[c.id] } : {}),
  }));
}

// ---- reading --------------------------------------------------------------------------------

/** ext-get: {action: "list" | "search" | "info", kind?, name?, query?} */
const LIST_TTL_MS = 120_000;
/** "core": plugins, MCP, channels and profiles (no toolsets); "tool": toolsets only; "targets": the profile list only; unset: everything. */
type ListScope = "all" | "core" | "tool" | "targets";
const listScope = (v: unknown): ListScope => (v === "core" || v === "tool" || v === "targets" ? v : "all");
const listCache = new Map<string, { at: number; p: Promise<ConfigResult> }>();
/** Forget the saved lists: something was changed, so the next read must ask the machine. */
export function clearExtCache(): void {
  listCache.clear();
}

async function extList(runtime: AgentRuntime, configFile: string, scope: ListScope = "all"): Promise<ConfigResult> {
  try {
    let items: Item[] = [];
    let available: Item[] = [];
    // Each Hermes CLI start costs seconds, so a panel asks only for the part it shows (scope).
    const noMain = scope === "tool" || scope === "targets";
    const [main, channels, targets, toolsets] = await Promise.all([
      (async (): Promise<{ items: Item[]; available: Item[] }> => {
        if (noMain) return { items: [], available: [] };
        if (runtime === "hermes") return { items: await listHermes(configFile), available: [] };
        if (runtime === "openclaw") return { items: await listOpenclaw(configFile), available: [] };
        if (runtime === "codex") return { items: await listCodex(configFile), available: [] };
        if (runtime === "claude") return await listClaude(configFile, false);
        return { items: [], available: [] };
      })(),
      noMain ? Promise.resolve([] as Item[]) : channelItems(runtime, configFile),
      scope === "tool" ? Promise.resolve([] as Target[]) : listTargets(runtime, configFile),
      runtime === "hermes" && (scope === "all" || scope === "tool") ? listToolsets(configFile) : Promise.resolve([] as Item[]),
    ]);
    items = main.items;
    available = main.available;
    items.push(...toolsets);
    return ok(`${items.length} installed`, { items, channels, targets, available: available.length, runtime });
  } catch (e) {
    return fail(e instanceof Error ? e.message.slice(0, 120) : "error");
  }
}

export async function extGet(runtime: AgentRuntime, configFile: string | undefined, content: string): Promise<ConfigResult> {
  if (configFile === undefined) return fail("this machine has no settings directory for this agent");
  const q = parse(content);
  if (!q) return fail("invalid request");
  try {
    if (q.action === "list") {
      // Each CLI start costs seconds, so a list asked again within a few seconds is answered from the last one;
      // "fresh" (the reload button) skips it, and any change clears it.
      const scope = listScope(q.scope);
      const key = `${runtime}|${configFile}|${scope}`;
      const hit = listCache.get(key);
      if (hit && q.fresh !== true && Date.now() - hit.at < LIST_TTL_MS) return await hit.p;
      const entry = { at: Number.POSITIVE_INFINITY, p: extList(runtime, configFile, scope) };
      listCache.set(key, entry); // a second ask while this one runs shares it
      const r = await entry.p;
      entry.at = Date.now(); // the clock starts when the answer is ready, not when the work began
      if (!r.ok && listCache.get(key) === entry) listCache.delete(key);
      return r;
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
    if (runtime === "hermes") {
      const row = (await channelItems(runtime, configFile)).find((i) => i.name === name);
      return ok(c.label, { kind, name, label: c.label, auth: c.auth, hint: c.hint, enabled: row?.enabled === true, detail: row?.detail ?? "belum tersambung", ...(c.hermesEnv ? { envName: c.hermesEnv, envSet: row?.enabled === true } : {}) });
    }
    return ok(c.label, { kind, name, label: c.label, auth: c.auth, hint: c.hint });
  }
  let text = "";
  if (runtime === "hermes" && kind === "plugin") {
    const [a, b] = await Promise.all([
      cli("hermes", ["plugins", "show", name], configFile, 60_000),
      cli("hermes", ["plugins", "config", name], configFile, 60_000),
    ]);
    text = `${cleanOut(a.out)}\n${cleanOut(b.out)}`;
  } else if (runtime === "openclaw" && kind === "plugin") {
    text = cleanOut((await cli("openclaw", ["plugins", "inspect", name, "--json"], configFile, 60_000)).out);
  } else if (runtime === "claude" && kind === "plugin") {
    text = cleanOut((await cli("claude", ["plugin", "details", name], configFile, 60_000)).out);
  } else if (runtime === "codex" && kind === "mcp") {
    text = cleanOut((await cli("codex", ["mcp", "get", name], configFile, 60_000)).out);
  } else if (runtime === "hermes" && kind === "mcp") {
    const local = await hermesMcpLocal(dirname(configFile), configFile);
    text = local.detail.get(name) || "Belum ada akun tersimpan. Tekan Uji koneksi untuk bertanya ke server.";
  }
  const have = runtime === "hermes" ? await envNamesSet(hermesEnvFile(configFile)) : new Set<string>();
  const env = envHints(text).map((n) => ({ name: n, set: have.has(n) }));
  return ok("details", { kind, name, detail: redactSecrets(text).slice(0, 2500), env, canSetEnv: runtime === "hermes" });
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
    // Device flow prints a code the person can approve from another machine. A container has no browser,
    // and Hermes still exits 0 when that login never finishes, so confirm() is what decides success.
    // The provider redirects to 127.0.0.1 on the agent machine. The browser is somewhere else, so the
    // operator pastes that failed address and Hermes completes the flow from the code in it.
    if (runtime === "hermes") return { cmd: "hermes", args: ["mcp", "login", name], needsCode: true, confirm: hermesMcpLoginDone, failMessage: hermesMcpLoginFailure };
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
  try {
    return await extActInner(runtime, configFile, content);
  } finally {
    clearExtCache();
  }
}

async function extActInner(runtime: AgentRuntime, configFile: string | undefined, content: string): Promise<ConfigResult> {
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
      if (act === "mcp-cred") return await setMcpCredential(runtime, configFile, kind, name, q, profile);
      if (act === "allow" && kind === "channel" && runtime === "hermes") return await setChannelAllow(configFile, name, q, profile);
      if (act === "approve" && kind === "channel") return await approvePairing(runtime, configFile, name, q, profile);
      if (act === "remove-access" && kind === "channel") return await revokeAccess(runtime, configFile, name, q, profile);
      if (act === "probe" && kind === "mcp" && runtime === "hermes") {
        const r = await cli("hermes", hp(profile, ["mcp", "test", name]), configFile, 60_000, "");
        const detail = redactSecrets(cleanOut(r.out)).slice(0, 2500);
        return r.code === 0 ? ok(`koneksi ${name} berhasil`, { detail }) : fail(detail || `uji koneksi gagal: exit ${String(r.code)}`);
      }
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

async function setChannelAllow(configFile: string, name: string, q: Req, profile?: string): Promise<ConfigResult> {
  const c = channelDef(name);
  if (!c?.hermesAllow) return fail("this channel has no allow list");
  const allowed = typeof q.allowed === "string" ? q.allowed.replace(/\s+/g, "") : "";
  if (!allowListOk(c.id, allowed)) return fail("invalid allow list");
  const r = await cli("hermes", hp(profile, ["config", "set", c.hermesAllow, allowed]), configFile, 60_000, "");
  return r.code === 0 ? ok(allowed === "" ? `allow list for ${c.label} cleared` : allowed === "*" ? `${c.label} is open to everyone` : `allow list for ${c.label} saved`) : fail(`could not save the allow list: ${tidy(r.out) || `exit ${String(r.code)}`}`);
}

/** Approves one waiting pairing request: the sender can then talk to the bot. Hermes takes the request id, OpenClaw the code. */
async function approvePairing(runtime: AgentRuntime, configFile: string, name: string, q: Req, profile?: string): Promise<ConfigResult> {
  const c = channelDef(name);
  if (!c) return fail("unknown channel");
  const ref = typeof q.ref === "string" ? q.ref.trim() : "";
  if (!PAIR_REF.test(ref)) return fail("invalid pairing reference");
  if (runtime === "hermes") {
    if (c.hermesAllow === undefined) return fail("this channel has no pairing");
    const r = await cli("hermes", hp(profile, ["pairing", "approve", c.id, ref]), configFile, 60_000, "");
    const text = cleanOut(r.out);
    return r.code === 0 && /Approved!/i.test(text) ? ok(`approved on ${c.label}`) : fail(/locked out/i.test(text) ? `${c.label} is locked after too many wrong codes; try again later` : /not found|expired/i.test(text) ? "the request was not found or has expired: ask the person to message the bot again" : "could not approve the request");
  }
  if (runtime !== "openclaw") return fail("this agent has no pairing");
  const account = typeof q.account === "string" && ACCOUNT_RE.test(q.account) ? ["--account", q.account] : [];
  const r = await cli("openclaw", ["pairing", "approve", "--channel", c.id, ...account, ref], configFile, 60_000, "");
  return r.code === 0 && /Approved/i.test(cleanOut(r.out)) ? ok(`approved on ${c.label}`) : fail(/No pending pairing request/i.test(cleanOut(r.out)) ? "the request was not found or has expired: ask the person to message the bot again" : "could not approve the request");
}

const ACCESS_ID = /^[-A-Za-z0-9_.@:+#]{1,120}$/;
/** Takes a person or a group off a channel: they can no longer talk to the bot. */
async function revokeAccess(runtime: AgentRuntime, configFile: string, name: string, q: Req, profile?: string): Promise<ConfigResult> {
  const c = channelDef(name);
  if (!c) return fail("unknown channel");
  const id = typeof q.ref === "string" ? q.ref.trim() : "";
  if (!ACCESS_ID.test(id) || id === "*" || id.startsWith("-") && runtime === "hermes" && q.scope !== "chat") return fail("invalid id");
  const scope = q.scope === "chat" ? "chat" : q.scope === "user" ? "user" : "";
  if (!scope) return fail("say whether this is a person or a group");
  const without = (list: string): string => list.split(",").map((x) => x.trim()).filter((x) => x && x !== id).join(",");
  if (runtime === "hermes") {
    const envFile = hermesEnvFile(configFile, profile);
    const envName = scope === "chat" ? HERMES_CHAT_ENV[c.id] : c.hermesAllow;
    if (!envName) return fail(scope === "chat" ? `${c.label} has no group list to remove from` : "this channel has no allow list");
    let done = false;
    if (scope === "user") {
      const r = await cli("hermes", hp(profile, ["pairing", "revoke", c.id, id]), configFile, 60_000, "");
      if (r.code === 0 && /revoked|removed/i.test(cleanOut(r.out)) && !/not (found|approved)/i.test(cleanOut(r.out))) done = true;
    }
    const cur = (await envValue(envFile, envName)) ?? "";
    if (cur.split(",").map((x) => x.trim()).includes(id)) {
      const r = await cli("hermes", hp(profile, ["config", "set", envName, without(cur)]), configFile, 60_000, "");
      if (r.code !== 0) return fail(`could not update the list: ${tidy(r.out) || `exit ${String(r.code)}`}`);
      done = true;
    }
    return done ? ok(`${scope === "chat" ? "group" : "access"} removed from ${c.label}`) : fail("not found: it may already be removed");
  }
  if (runtime !== "openclaw") return fail("this agent has no channel access list");
  let done = false;
  const base = `channels.${c.id}`;
  const cfg = rec(jsonOf((await cli("openclaw", ["config", "get", base, "--json"], configFile, 30_000)).out));
  const put = async (path: string, value: unknown): Promise<string | undefined> => {
    const r = await cli("openclaw", ["config", "set", path, JSON.stringify(value), "--strict-json"], configFile, 60_000, "");
    return r.code === 0 ? undefined : `could not update the config: ${tidy(r.out) || `exit ${String(r.code)}`}`;
  };
  const bare = (x: unknown) => String(x).replace(/^(telegram|tg):/i, "");
  const targets: [string, Record<string, unknown>][] = [[base, cfg], ...Object.entries(rec(cfg.accounts)).filter(([a]) => ACCOUNT_RE.test(a)).map(([a, v]): [string, Record<string, unknown>] => [`${base}.accounts.${a}`, rec(v)])];
  for (const [path, node] of targets) {
    if (scope === "user" && Array.isArray(node.allowFrom) && node.allowFrom.some((x) => bare(x) === id)) {
      const e = await put(`${path}.allowFrom`, node.allowFrom.filter((x) => bare(x) !== id));
      if (e) return fail(e);
      done = true;
    }
    if (scope === "chat" && Object.hasOwn(rec(node.groups), id)) {
      const g = { ...rec(node.groups) };
      delete g[id];
      const e = await put(`${path}.groups`, g);
      if (e) return fail(e);
      done = true;
    }
  }
  if (scope === "user") {
    const db = await openclawDb(configFile, true);
    if (db) {
      try {
        const r = db.prepare("delete from channel_pairing_allow_entries where channel_key = ? and entry in (?, ?, ?)").run(c.id, id, `telegram:${id}`, `tg:${id}`);
        if (Number(r.changes) > 0) done = true;
      } catch {
        return fail("could not update the pairing store");
      } finally {
        db.close();
      }
    }
  }
  return done ? ok(`${scope === "chat" ? "group" : "access"} removed from ${c.label}`) : fail("not found: it may already be removed");
}

async function setMcpCredential(runtime: AgentRuntime, configFile: string, kind: ExtKind, name: string, q: Req, profile?: string): Promise<ConfigResult> {
  if (runtime !== "hermes" || kind !== "mcp") return fail("this credential is saved through Hermes MCP settings");
  const mode = q.mode === "token" || q.mode === "oauth" ? q.mode : "";
  const plan = hermesMcpCredentialKeys(name, mode);
  if (!plan) return fail("invalid server name");
  const clientId = typeof q.clientId === "string" ? q.clientId : "";
  if (mode === "oauth" && !/^[A-Za-z0-9][A-Za-z0-9._-]{7,80}$/.test(clientId)) return fail("invalid OAuth client id");
  let secret: string | undefined;
  try {
    secret = await secretOf(configFile, q.sealed);
  } catch (e) {
    return fail(e instanceof Error && e.message.startsWith("the credential") ? e.message : "could not open the credential (sealed to another key?)");
  }
  if (secret === undefined) return fail("credential missing");
  const token = secret.replace(/^Bearer\s+/i, "");
  if (mode === "token" && (token.length < 8 || /\s/.test(token))) return fail("the token does not look valid");
  if (mode === "oauth" && (secret.length < 8 || /\s/.test(secret))) return fail("the client secret does not look valid");
  const hidden = mode === "token" ? `Bearer ${token}` : secret;
  for (const step of plan) {
    const value = step.source === "oauth" ? "oauth" : step.source === "id" ? clientId : step.source === "token" ? `Bearer ${token}` : secret;
    const r = await cli("hermes", hp(profile, ["config", "set", step.key, value]), configFile, 60_000, "");
    if (r.code !== 0) return fail(`could not save ${step.key}: ${tidy(r.out, hidden) || `exit ${String(r.code)}`}`);
  }
  return ok(mode === "token" ? `access token saved for ${name}` : `OAuth client saved for ${name}; sign in next`);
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
  if (url !== undefined && !mcpUrlAllowed(url)) return fail("invalid web address: use https, no credential in the address, and not a local or private network (set SUPERLINK_ALLOW_PRIVATE_SOURCES=1 on this machine to allow one)");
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
  const exists = runtime === "hermes" ? hermesMcpItems((await cli("hermes", hp(profile, ["mcp", "list", "--json"]), configFile, 60_000)).out).some((i) => i.name === name) : false;
  const stdin = runtime === "hermes" ? hermesMcpAddStdin({ url: url !== undefined, oauth, exists }) : "";
  const r = await cli(cmd, argv, configFile, 120_000, stdin);
  const t = tidy(r.out);
  if (r.code !== 0 || (runtime === "hermes" && hermesMcpNotSaved(r.out))) return fail(`could not add it: ${t || "Hermes did not save the server"}`);
  // A failed first connection is saved switched off. Turn it on so the server stays in the list.
  if (runtime === "hermes" && /disabled/i.test(r.out)) {
    const en = await cli("hermes", hp(profile, ["mcp", "enable", name]), configFile, 30_000, "");
    if (en.code !== 0) return fail(`saved but could not switch it on: ${tidy(en.out) || `exit ${String(en.code)}`}`);
  }
  const needsSignIn = runtime === "hermes" && /failed to connect|save config anyway|disabled/i.test(r.out);
  return ok(`MCP server ${name} added${t ? ` - ${t}` : ""}${needsSignIn || oauth ? "; sign in next" : ""}`);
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
  const src = await open(configFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let before: string;
  try {
    before = await src.readFile("utf8");
  } finally {
    await src.close();
  }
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
  await backupRegularFile(configFile);
  await replaceRegularFile(configFile, text, await assertRegularFile(configFile));
  return ok(`${name}: ${act === "grant" ? "allowed for" : "removed from"} ${done.join(", ")}`);
}
