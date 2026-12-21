import { readdir, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { fastStartEnv } from "./cliEnv.js";
import { isBlockedAddress, isBlockedHostname } from "./netguard.js";
import { basename, dirname, join } from "node:path";
import { assertRegularFile, backupRegularFile, replaceRegularFile, type RegularFile } from "./dirlock.js";
import type { AgentRuntime } from "../hub-client/types.js";

/**
 * Agent settings the dashboard may read and change. Each runtime keeps its own
 * file format, so each has an adapter that edits only the keys listed here and
 * leaves the rest of the file (comments, order, other settings) as it was.
 * Only a short list of low-risk scalar settings is exposed; values that switch
 * off a safety control (a sandbox, an approval prompt) are not offered.
 */

export type FieldType = "string" | "enum" | "int" | "bool" | "chain";

export interface ConfigField {
  key: string;
  label: string;
  type: FieldType;
  /** Where the value lives: a JSON/YAML path, or a single top-level TOML key. */
  path: string[];
  options?: string[];
  /** Enum values that lower a safety control: they need an explicit confirmation. */
  risky?: string[];
  /** The form shows a dropdown of the machine's providers / models for this field. */
  pick?: "provider" | "model";
  min?: number;
  max?: number;
  hint?: string;
  /** string fields: the accepted shape. */
  pattern?: RegExp;
  /** string fields: an empty value removes the setting (the agent then uses its default). */
  clearable?: boolean;
}

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const DURATION_RE = /^[0-9]{1,4}(s|m|h)$/;

const URL_RE = /^https?:\/\/[^\s"']{3,300}$/;

const FIELDS: Record<AgentRuntime, ConfigField[]> = {
  claude: [
    { key: "model", label: "Model", type: "string", path: ["model"], pattern: MODEL_RE, pick: "model", hint: "mis. sonnet, opus, claude-sonnet-5-5" },
    { key: "permissionMode", label: "Mode izin bawaan", type: "enum", path: ["permissions", "defaultMode"], options: ["default", "acceptEdits", "plan"], risky: ["bypassPermissions"] },
    { key: "cleanupPeriodDays", label: "Simpan riwayat percakapan (hari)", type: "int", path: ["cleanupPeriodDays"], min: 1, max: 3650 },
    { key: "includeCoAuthoredBy", label: "Tambahkan Co-Authored-By pada commit", type: "bool", path: ["includeCoAuthoredBy"] },
    { key: "alwaysThinkingEnabled", label: "Selalu aktifkan mode berpikir", type: "bool", path: ["alwaysThinkingEnabled"] },
  ],
  codex: [
    { key: "provider", label: "Penyedia model", type: "string", path: ["model_provider"], pattern: MODEL_RE, pick: "provider" },
    { key: "model", label: "Model", type: "string", path: ["model"], pattern: MODEL_RE, pick: "model" },
    { key: "reasoningEffort", label: "Upaya penalaran", type: "enum", path: ["model_reasoning_effort"], options: ["minimal", "low", "medium", "high"] },
    { key: "reasoningSummary", label: "Ringkasan penalaran", type: "enum", path: ["model_reasoning_summary"], options: ["auto", "concise", "detailed", "none"] },
    { key: "verbosity", label: "Panjang jawaban", type: "enum", path: ["model_verbosity"], options: ["low", "medium", "high"] },
    { key: "approvalPolicy", label: "Kebijakan persetujuan", type: "enum", path: ["approval_policy"], options: ["untrusted", "on-failure", "on-request"], risky: ["never"] },
    { key: "sandboxMode", label: "Mode sandbox", type: "enum", path: ["sandbox_mode"], options: ["read-only", "workspace-write"], risky: ["danger-full-access"] },
  ],
  hermes: [
    { key: "provider", label: "Penyedia model", type: "string", path: ["model", "provider"], pattern: MODEL_RE, pick: "provider" },
    { key: "model", label: "Model", type: "string", path: ["model", "default"], pattern: MODEL_RE, pick: "model" },
    { key: "baseUrl", label: "Base URL penyedia", type: "string", path: ["model", "base_url"], pattern: URL_RE, clearable: true, hint: "mis. https://api.x.ai/v1" },
    { key: "maxTurns", label: "Maksimum giliran tool per percakapan", type: "int", path: ["agent", "max_turns"], min: 1, max: 1000 },
    { key: "fallbacks", label: "Model cadangan (fallback)", type: "chain", path: ["fallback_model"] },
  ],
  openclaw: [
    { key: "model", label: "Model utama", type: "string", path: ["agents", "defaults", "model", "primary"], pattern: MODEL_RE, pick: "model", hint: "mis. anthropic/claude-sonnet-5" },
    { key: "fallbacks", label: "Model cadangan (fallback)", type: "chain", path: ["agents", "defaults", "model", "fallbacks"] },
    { key: "heartbeat", label: "Interval heartbeat", type: "string", path: ["agents", "defaults", "heartbeat", "every"], pattern: DURATION_RE, hint: "mis. 30m" },
  ],
};

const AGENT_ID_RE = /^[a-z][a-z0-9-]{1,30}$/;
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "adaptive", "max", "ultra"];

/**
 * The settings of one OpenClaw agent live under agents.entries.<id>, and what an
 * agent does not set it inherits from agents.defaults. Without a scope (or for
 * the other runtimes) these are the machine-wide settings.
 */
function fieldsOf(runtime: AgentRuntime, scope?: string): ConfigField[] {
  if (runtime !== "openclaw" || scope === undefined) return FIELDS[runtime];
  if (!AGENT_ID_RE.test(scope)) throw new Error("not a valid agent id");
  const mine = (rest: string[]): string[] => ["agents", "entries", scope, ...rest];
  return [
    ...FIELDS.openclaw.map((f) => ({ ...f, path: mine(f.path.slice(2)), clearable: true })),
    { key: "thinkingDefault", label: "Tingkat berpikir bawaan", type: "enum" as const, path: mine(["thinkingDefault"]), options: THINKING, clearable: true },
    { key: "reasoningDefault", label: "Tampilan penalaran", type: "enum" as const, path: mine(["reasoningDefault"]), options: ["off", "on", "stream"], clearable: true },
  ];
}

/** An entry may spell its model as a plain string; the settings treat that as {primary}. */
function normalizeEntry(doc: unknown, scope: string | undefined): void {
  if (scope === undefined || typeof doc !== "object" || doc === null) return;
  const entry = ((doc as Record<string, any>)["agents"]?.["entries"] as Record<string, any> | undefined)?.[scope];
  if (typeof entry === "object" && entry !== null && typeof entry.model === "string") entry.model = { primary: entry.model };
}

const FORMAT: Record<AgentRuntime, "json" | "toml" | "yaml"> = { claude: "json", codex: "toml", hermes: "yaml", openclaw: "json" };

/**
 * How a runtime decides who may chat with an agent. Add a row when a new runtime
 * gains chat routing; the dashboard only switches on `kind`.
 * binding: one route per agent (OpenClaw bindings).
 * allow: one id list per channel (Hermes .env).
 * none: the runtime has no chat routing yet.
 */
export function chatPolicy(runtime: AgentRuntime): { kind: "binding" | "allow" | "none"; note: string } {
  if (runtime === "openclaw") return { kind: "binding", note: "Tiap agent OpenClaw punya routing sendiri: channel, akun, dan nomor atau id yang boleh chat dengan agent itu." };
  if (runtime === "hermes") return { kind: "allow", note: "Hermes mengatur siapa yang boleh chat per channel, di daftar id pada Channel komunikasi. Daftar itu milik profil yang sedang dibuka, bukan satu daftar terpisah per nama agent." };
  return { kind: "none", note: "Runtime ini belum punya routing chat. Tambahkan kebijakannya di chatPolicy agar agent lain bisa dilayani dengan cara yang sama." };
}

/** Settings offered for a runtime (a copy; safe to expose). */
export function configFieldsFor(runtime: AgentRuntime): ConfigField[] {
  return FIELDS[runtime].map((f) => ({ ...f }));
}

type Scalar = string | number | boolean;

// ---------- JSON ----------

function jsonGet(doc: unknown, path: string[]): Scalar | undefined {
  let cur: unknown = doc;
  for (const p of path) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return typeof cur === "string" || typeof cur === "number" || typeof cur === "boolean" ? cur : undefined;
}

function jsonSet(doc: Record<string, unknown>, path: string[], value: Scalar): void {
  let cur = doc;
  for (const p of path.slice(0, -1)) {
    const next = cur[p];
    if (next === undefined) cur[p] = {};
    else if (typeof next !== "object" || next === null || Array.isArray(next)) throw new Error(`"${p}" is not an object in this file`);
    cur = cur[p] as Record<string, unknown>;
  }
  cur[path[path.length - 1]!] = value;
}

function jsonDelete(doc: Record<string, unknown>, path: string[]): void {
  let cur: unknown = doc;
  for (const p of path.slice(0, -1)) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return;
    cur = (cur as Record<string, unknown>)[p];
  }
  if (typeof cur === "object" && cur !== null && !Array.isArray(cur)) delete (cur as Record<string, unknown>)[path[path.length - 1]!];
}

// ---------- TOML (top-level scalars only) ----------

const TABLE_RE = /^\s*\[/;

function scalarBare(bare: string): Scalar {
  if (bare === "true") return true;
  if (bare === "false") return false;
  return /^-?\d+$/.test(bare) ? Number(bare) : bare;
}

const literal = (v: Scalar): string => (typeof v === "string" ? `"${v}"` : String(v));

function tomlParse(raw: string): Scalar {
  const t = raw.trim();
  const q = /^"((?:[^"\\]|\\.)*)"/.exec(t) ?? /^'([^']*)'/.exec(t);
  if (q) return q[1]!;
  const bare = t.replace(/\s+#.*$/, "").trim();
  return scalarBare(bare);
}

function tomlGet(text: string, key: string): Scalar | undefined {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`);
  for (const line of text.split("\n")) {
    if (TABLE_RE.test(line)) return undefined; // top-level keys end at the first table
    const m = re.exec(line.replace(/\r$/, ""));
    if (m) return tomlParse(m[1]!);
  }
  return undefined;
}

function tomlSet(text: string, key: string, value: Scalar): string {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split("\n");
  const re = new RegExp(`^(\\s*${key}\\s*=\\s*)(.*?)(\\s+#.*)?(\\r?)$`);
  const lit = literal(value);
  let firstTable = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (TABLE_RE.test(lines[i]!)) {
      firstTable = i;
      break;
    }
    const m = re.exec(lines[i]!);
    if (m) {
      lines[i] = `${m[1]}${lit}${m[3] ?? ""}${m[4] ?? ""}`;
      return lines.join("\n");
    }
  }
  // Absent: add it after the other top-level keys, before the first table.
  let at = firstTable;
  while (at > 0 && lines[at - 1]!.trim() === "") at--;
  lines.splice(at, 0, `${key} = ${lit}${nl === "\r\n" ? "\r" : ""}`);
  return lines.join("\n");
}

// ---------- YAML (section.key scalars, 2-space indent) ----------

function yamlScalar(raw: string): Scalar {
  const t = raw.trim();
  const q = /^"((?:[^"\\]|\\.)*)"/.exec(t) ?? /^'([^']*)'/.exec(t);
  if (q) return q[1]!;
  const bare = t.replace(/\s+#.*$/, "").trim();
  return scalarBare(bare);
}

interface YamlSpot {
  header: number;
  line: number;
  end: number;
}

function yamlLocate(lines: string[], section: string, key: string): YamlSpot | undefined {
  const head = new RegExp(`^${section}:\\s*(#.*)?\\r?$`);
  const header = lines.findIndex((l) => head.test(l));
  if (header < 0) return undefined;
  let end = lines.length;
  for (let i = header + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.trim() !== "" && !l.startsWith(" ") && !l.startsWith("#")) {
      end = i;
      break;
    }
  }
  const kre = new RegExp(`^  ${key}:(\\s.*|\\r?)$`);
  for (let i = header + 1; i < end; i++) if (kre.test(lines[i]!)) return { header, line: i, end };
  return { header, line: -1, end };
}

function yamlGet(text: string, path: string[]): Scalar | undefined {
  const [section, key] = path as [string, string];
  const lines = text.split("\n");
  const spot = yamlLocate(lines, section, key);
  if (!spot || spot.line < 0) return undefined;
  const m = new RegExp(`^  ${key}:\\s*(.*?)\\r?$`).exec(lines[spot.line]!);
  return m && m[1] !== "" ? yamlScalar(m[1]!) : undefined;
}

function yamlSet(text: string, path: string[], value: Scalar): string {
  const [section, key] = path as [string, string];
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const cr = nl === "\r\n" ? "\r" : "";
  const lines = text.split("\n");
  const lit = literal(value);
  const spot = yamlLocate(lines, section, key);
  if (!spot) {
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
    lines.push(`${cr}`, `${section}:${cr}`, `  ${key}: ${lit}${cr}`, "");
    return lines.join("\n");
  }
  if (spot.line >= 0) {
    const m = /^(  [A-Za-z0-9_]+:\s*)(".*?"|'.*?'|[^#\r]*?)(\s+#.*)?(\r?)$/.exec(lines[spot.line]!);
    lines[spot.line] = m ? `${m[1]}${lit}${m[3] ?? ""}${m[4] ?? ""}` : `  ${key}: ${lit}${cr}`;
    return lines.join("\n");
  }
  lines.splice(spot.header + 1, 0, `  ${key}: ${lit}${cr}`);
  return lines.join("\n");
}

// ---------- fallback chain (an ordered list of provider + model) ----------

export const MAX_FALLBACKS = 5;
export interface ChainEntry {
  provider: string;
  model: string;
}

const canon = (e: ChainEntry[]): string => (e.length === 0 ? "" : JSON.stringify(e.map((x) => ({ provider: x.provider, model: x.model }))));

/** OpenClaw keeps "provider/model" strings; Hermes keeps provider and model apart. */
function openclawEntry(x: unknown): ChainEntry | undefined {
  if (typeof x !== "string") return undefined;
  const i = x.indexOf("/");
  return i > 0 ? { provider: x.slice(0, i), model: x.slice(i + 1) } : undefined;
}

function jsonChainGet(doc: unknown, path: string[]): ChainEntry[] {
  let cur: unknown = doc;
  for (const p of path) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return [];
    cur = (cur as Record<string, unknown>)[p];
  }
  return Array.isArray(cur) ? cur.map(openclawEntry).filter((x): x is ChainEntry => x !== undefined) : [];
}

function jsonChainSet(doc: Record<string, unknown>, path: string[], entries: ChainEntry[]): void {
  if (entries.length === 0) {
    let cur: unknown = doc;
    for (const p of path.slice(0, -1)) {
      if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return;
      cur = (cur as Record<string, unknown>)[p];
    }
    if (typeof cur === "object" && cur !== null && !Array.isArray(cur)) delete (cur as Record<string, unknown>)[path[path.length - 1]!];
    return;
  }
  let cur = doc;
  for (const p of path.slice(0, -1)) {
    const next = cur[p];
    if (next === undefined) cur[p] = {};
    else if (typeof next !== "object" || next === null || Array.isArray(next)) throw new Error(`"${p}" is not an object in this file`);
    cur = cur[p] as Record<string, unknown>;
  }
  cur[path[path.length - 1]!] = entries.map((e) => (e.model.startsWith(`${e.provider}/`) ? e.model : `${e.provider}/${e.model}`));
}

const FB_HEAD = /^fallback_model:\s*(.*?)\r?$/;

function yamlChainSpan(lines: string[]): { start: number; end: number } | undefined {
  const start = lines.findIndex((l) => FB_HEAD.test(l));
  if (start < 0) return undefined;
  let end = start + 1;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.trim() === "" || l.startsWith("#")) continue;
    if (l.startsWith(" ") || l.startsWith("-")) end = i + 1;
    else break;
  }
  return { start, end };
}

function yamlChainGet(text: string): ChainEntry[] {
  const lines = text.split("\n");
  const span = yamlChainSpan(lines);
  if (!span) return [];
  const out: Array<Record<string, string>> = [];
  const inline = /^\{(.*)\}\s*(#.*)?$/.exec(FB_HEAD.exec(lines[span.start]!)![1]!.trim());
  const take = (cur: Record<string, string>, kv: string): void => {
    const m = /^([A-Za-z_]+):\s*(.*?)\s*$/.exec(kv.replace(/\s+#.*$/, ""));
    if (m) cur[m[1]!] = String(yamlScalar(m[2]!));
  };
  if (inline) {
    const cur: Record<string, string> = {};
    for (const part of inline[1]!.split(",")) take(cur, part.trim());
    out.push(cur);
  } else {
    let cur: Record<string, string> | undefined;
    for (const raw of lines.slice(span.start + 1, span.end)) {
      const t = raw.replace(/\r$/, "").trim();
      if (t === "" || t.startsWith("#")) continue;
      if (t.startsWith("- ")) {
        cur = {};
        out.push(cur);
        take(cur, t.slice(2).trim());
      } else if (cur) take(cur, t);
      else {
        cur = {};
        out.push(cur);
        take(cur, t);
      }
    }
  }
  return out.filter((e) => e["provider"] && e["model"]).map((e) => ({ provider: e["provider"]!, model: e["model"]! }));
}

function yamlChainSet(text: string, entries: ChainEntry[]): string {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const cr = nl === "\r\n" ? "\r" : "";
  const lines = text.split("\n");
  const span = yamlChainSpan(lines);
  const block = entries.length === 0 ? [] : [`fallback_model:${cr}`, ...entries.flatMap((e) => [`  - provider: "${e.provider}"${cr}`, `    model: "${e.model}"${cr}`])];
  if (span) {
    lines.splice(span.start, span.end - span.start, ...block);
    return lines.join("\n");
  }
  if (block.length === 0) return text;
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  lines.push(`${cr}`, ...block, "");
  return lines.join("\n");
}

function parseChain(v: unknown, runtime: AgentRuntime): ChainEntry[] {
  if (v === "") return [];
  let arr: unknown;
  try {
    arr = JSON.parse(typeof v === "string" ? v : "");
  } catch {
    throw new Error("fallbacks: not a valid list");
  }
  if (!Array.isArray(arr) || arr.length > MAX_FALLBACKS) throw new Error(`fallbacks: a list of at most ${MAX_FALLBACKS} models`);
  const out: ChainEntry[] = [];
  for (const x of arr as Array<{ provider?: unknown; model?: unknown }>) {
    if (typeof x?.provider !== "string" || typeof x.model !== "string" || !PROVIDER_ID.test(x.provider) || !MODEL_RE.test(x.model)) throw new Error("fallbacks: each entry needs a provider and a model");
    const model = runtime === "openclaw" && x.model.startsWith(`${x.provider}/`) ? x.model.slice(x.provider.length + 1) : x.model;
    out.push({ provider: x.provider, model });
  }
  return out;
}

// ---------- validation and the two commands ----------

function validate(f: ConfigField, v: unknown, runtime: AgentRuntime): Scalar {
  if (f.type === "chain") return canon(parseChain(v, runtime));
  if (f.type === "bool") {
    if (typeof v !== "boolean") throw new Error(`${f.key}: true or false`);
    return v;
  }
  if (f.type === "int") {
    if (typeof v !== "number" || !Number.isInteger(v) || v < (f.min ?? 0) || v > (f.max ?? 1e9)) throw new Error(`${f.key}: whole number ${f.min}-${f.max}`);
    return v;
  }
  if (typeof v !== "string") throw new Error(`${f.key}: text expected`);
  if (f.type === "enum") {
    if (v === "" && f.clearable) return v;
    if (!f.options!.includes(v) && !(f.risky ?? []).includes(v)) throw new Error(`${f.key}: one of ${[...f.options!, ...(f.risky ?? [])].join(", ")}`);
    return v;
  }
  if (v === "" && f.clearable) return v;
  if (!(f.pattern ?? MODEL_RE).test(v)) throw new Error(`${f.key}: not an accepted value${f.hint ? ` (${f.hint})` : ""}`);
  return v;
}

export interface ConfigResult {
  ok: boolean;
  message: string;
  content?: string;
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return (await readFile(file, "utf8")).replace(/^﻿/, "");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function valueOf(runtime: AgentRuntime, text: string | undefined, f: ConfigField, scope?: string): Scalar | undefined {
  if (text === undefined) return undefined;
  const fmt = FORMAT[runtime];
  const parse = (): unknown => {
    const d = JSON.parse(text.trim() === "" ? "{}" : text) as unknown;
    normalizeEntry(d, scope);
    return d;
  };
  if (f.type === "chain") return canon(fmt === "json" ? jsonChainGet(parse(), f.path) : yamlChainGet(text));
  if (fmt === "json") return jsonGet(parse(), f.path);
  if (fmt === "toml") return tomlGet(text, f.path[0]!);
  return yamlGet(text, f.path);
}

/** The settings of one agent, as the dashboard form needs them. Never throws. */
/** Providers each agent can sign in to with OAuth (empty: not known, the person types the id). Hermes' list is its own `_OAUTH_CAPABLE_PROVIDERS`. */
export const OAUTH_PROVIDERS: Record<AgentRuntime, { id: string; name: string }[]> = {
  hermes: [
    { id: "xai-oauth", name: "xAI (Grok)" },
    { id: "openai-codex", name: "OpenAI Codex (ChatGPT)" },
    { id: "anthropic", name: "Anthropic (Claude)" },
    { id: "nous", name: "Nous Portal" },
    { id: "qwen-oauth", name: "Qwen" },
    { id: "minimax-oauth", name: "MiniMax" },
  ],
  codex: [{ id: "openai", name: "OpenAI (ChatGPT)" }],
  claude: [{ id: "anthropic", name: "Claude (langganan)" }, { id: "anthropic-console", name: "Anthropic Console (API)" }],
  openclaw: [],
};

// ---------- routing bindings (OpenClaw) ----------

interface RouteMatch {
  channel?: unknown;
  accountId?: unknown;
  peer?: { kind?: unknown; id?: unknown };
}

const bindKeyOf = (m: RouteMatch): string => [String(m.channel ?? ""), String(m.accountId ?? ""), m.peer ? `${String(m.peer.kind ?? "")}:${String(m.peer.id ?? "")}` : ""].join("|");
const isRoute = (b: any): boolean => typeof b === "object" && b !== null && (b.type === undefined || b.type === "route") && typeof b.match === "object" && b.match !== null;

/** The routes of one agent, plus the channels the gateway has configured (for the form's dropdown). */
function bindingInfo(text: string, agent: string): { bindings: unknown[]; channels: string[] } {
  const doc = JSON.parse(text.trim() === "" ? "{}" : text) as Record<string, any>;
  const list: any[] = Array.isArray(doc["bindings"]) ? doc["bindings"] : [];
  const bindings = list
    .filter((b) => isRoute(b) && b.agentId === agent)
    .map((b) => ({ key: bindKeyOf(b.match), channel: String(b.match.channel ?? ""), ...(b.match.accountId === undefined ? {} : { accountId: String(b.match.accountId) }), ...(b.match.peer ? { peerKind: String(b.match.peer.kind ?? ""), peerId: String(b.match.peer.id ?? "") } : {}) }));
  const channels = typeof doc["channels"] === "object" && doc["channels"] !== null ? Object.keys(doc["channels"]).slice(0, 40) : [];
  return { bindings, channels };
}

const CHANNEL_RE = /^[a-z][a-z0-9_-]{1,30}$/;
const ACCOUNT_RE = /^[A-Za-z0-9_.*-]{1,64}$/;
const PEER_ID_RE = /^[A-Za-z0-9+@._:-]{1,96}$/;

function parseBindKey(key: unknown): RouteMatch {
  if (typeof key !== "string") throw new Error("binding: text expected");
  const parts = key.split("|");
  if (parts.length !== 3) throw new Error("binding: wrong shape");
  const [channel, accountId, peer] = parts as [string, string, string];
  if (!CHANNEL_RE.test(channel)) throw new Error("binding: channel is not valid");
  if (accountId !== "" && !ACCOUNT_RE.test(accountId)) throw new Error("binding: account is not valid");
  const m: RouteMatch = { channel };
  if (accountId !== "") m.accountId = accountId;
  if (peer !== "") {
    const i = peer.indexOf(":");
    const kind = peer.slice(0, i);
    const id = peer.slice(i + 1);
    if (i < 0 || !["direct", "group", "channel"].includes(kind) || !PEER_ID_RE.test(id)) throw new Error("binding: peer is not valid (direct:<number> or group:<id>)");
    m.peer = { kind, id };
  }
  if (m.accountId === undefined && m.peer === undefined) throw new Error("binding: give an account or a peer, a whole channel is too broad to add from here");
  return m;
}

function applyBinding(doc: Record<string, any>, scope: string, op: "add" | "remove", key: unknown): void {
  if (typeof doc["agents"]?.["entries"]?.[scope] !== "object") throw new Error(`agent ${scope} is not in this gateway's settings`);
  const match = parseBindKey(key);
  const canonKey = bindKeyOf(match);
  if (doc["bindings"] === undefined) doc["bindings"] = [];
  if (!Array.isArray(doc["bindings"])) throw new Error('"bindings" is not a list in this file');
  const list = doc["bindings"] as any[];
  if (op === "add") {
    const clash = list.find((b) => isRoute(b) && bindKeyOf(b.match) === canonKey);
    if (clash) throw new Error(`that route already goes to ${String(clash.agentId)}`);
    list.push({ agentId: scope, match });
    return;
  }
  const i = list.findIndex((b) => isRoute(b) && b.agentId === scope && bindKeyOf(b.match) === canonKey);
  if (i < 0) throw new Error("that route is not bound to this agent");
  list.splice(i, 1);
}

export async function readAgentConfig(runtime: AgentRuntime, file: string | undefined, scope?: string): Promise<ConfigResult> {
  if (file === undefined) return { ok: false, message: "this machine has no settings file for this agent" };
  try {
    const text = await readText(file);
    const scoped = runtime === "openclaw" && scope !== undefined;
    const fields = fieldsOf(runtime, scope).map((f) => {
      const value = valueOf(runtime, text, f, scope);
      // What the agent falls back to when it sets nothing itself.
      const inherited = scoped && (value === undefined || value === "") ? valueOf(runtime, text, { ...f, path: ["agents", "defaults", ...f.path.slice(3)] }) : undefined;
      return { key: f.key, label: f.label, type: f.type, ...(inherited === undefined || inherited === "" ? {} : { inherited }), ...(f.options ? { options: f.options } : {}), ...(f.risky ? { risky: f.risky } : {}), ...(f.pick ? { pick: f.pick } : {}), ...(f.clearable ? { clearable: true } : {}), ...(f.min !== undefined ? { min: f.min, max: f.max } : {}), ...(f.hint ? { hint: f.hint } : {}), ...(value === undefined ? {} : { value }) };
    });
    const extra = scoped && text !== undefined ? bindingInfo(text, scope!) : {};
    return { ok: true, message: "read", content: JSON.stringify({ file: basename(file), exists: text !== undefined, format: FORMAT[runtime], oauth: OAUTH_PROVIDERS[runtime], chat: chatPolicy(runtime), ...(scoped ? { scope } : {}), ...extra, fields }) };
  } catch (e) {
    return { ok: false, message: `cannot read settings: ${e instanceof Error ? e.message.slice(0, 100) : "error"}` };
  }
}

async function keepBackups(file: string): Promise<string> {
  const name = await backupRegularFile(file);
  const old = (await readdir(dirname(file))).filter((n) => n.startsWith(`${basename(file)}.superlink-bak-`)).sort();
  for (const n of old.slice(0, Math.max(0, old.length - 3))) await rm(join(dirname(file), n), { force: true });
  return name;
}

async function previousFile(file: string, exists: boolean): Promise<RegularFile | undefined> {
  if (!exists) return undefined;
  return assertRegularFile(file);
}

/** Applies a patch of {settingKey: value}. Everything is validated before anything is written. */
export async function writeAgentConfig(runtime: AgentRuntime, file: string | undefined, patchJson: string, scope?: string): Promise<ConfigResult> {
  if (file === undefined) return { ok: false, message: "this machine has no settings file for this agent" };
  let patch: Record<string, unknown>;
  try {
    patch = JSON.parse(patchJson) as Record<string, unknown>;
  } catch {
    return { ok: false, message: "invalid settings patch" };
  }
  const changes: Array<[ConfigField, Scalar]> = [];
  const routes: Array<["add" | "remove", unknown]> = [];
  try {
    const confirmed = patch["confirmRisk"] === true;
    const fields = fieldsOf(runtime, scope);
    for (const [k, v] of Object.entries(patch)) {
      if (k === "confirmRisk") continue;
      if (k === "bindAdd" || k === "bindRemove") {
        if (runtime !== "openclaw" || scope === undefined) throw new Error(`${k}: only for an OpenClaw agent`);
        if (!confirmed) throw new Error("changing routes changes who this agent talks to; confirm it explicitly");
        routes.push([k === "bindAdd" ? "add" : "remove", v]);
        continue;
      }
      const f = fields.find((x) => x.key === k);
      if (!f) throw new Error(`${k}: not a setting that can be changed here`);
      const val = validate(f, v, runtime);
      if (typeof val === "string" && (f.risky ?? []).includes(val) && !confirmed) throw new Error(`${f.key}: "${val}" lowers a safety control; confirm it explicitly`);
      changes.push([f, val]);
    }
    const before = await readText(file);
    if (before === undefined && runtime !== "claude") return { ok: false, message: "the settings file does not exist on this machine" };
    let text = before ?? "{}\n";
    const fmt = FORMAT[runtime];
    const done: string[] = [];
    if (fmt === "json") {
      const doc = JSON.parse(text.trim() === "" ? "{}" : text) as Record<string, unknown>;
      if (scope !== undefined && runtime === "openclaw" && typeof (doc["agents"] as any)?.["entries"]?.[scope] !== "object") throw new Error(`agent ${scope} is not in this gateway's settings`);
      normalizeEntry(doc, scope);
      for (const [f, v] of changes) {
        if (f.type === "chain") {
          if (canon(jsonChainGet(doc, f.path)) === v) continue;
          jsonChainSet(doc, f.path, parseChain(v, runtime));
          done.push(f.key);
          continue;
        }
        if (v === "") {
          // An empty value removes the setting: the agent goes back to its default.
          if (jsonGet(doc, f.path) === undefined) continue;
          jsonDelete(doc, f.path);
          done.push(f.key);
          continue;
        }
        if (jsonGet(doc, f.path) === v) continue;
        jsonSet(doc, f.path, v);
        done.push(f.key);
      }
      for (const [op, key] of routes) {
        applyBinding(doc as Record<string, any>, scope!, op, key);
        done.push(op === "add" ? "bindAdd" : "bindRemove");
      }
      text = `${JSON.stringify(doc, null, 2)}\n`;
    } else {
      for (const [f, v] of changes) {
        if (valueOf(runtime, text, f, scope) === v) continue;
        text = f.type === "chain" ? yamlChainSet(text, parseChain(v, runtime)) : fmt === "toml" ? tomlSet(text, f.path[0]!, v) : yamlSet(text, f.path, v);
        done.push(f.key);
      }
    }
    if (done.length === 0) return { ok: true, message: "no change" };
    // Round-trip the result before trusting it: the setting must read back as written.
    for (const [f, v] of changes) if (done.includes(f.key) && valueOf(runtime, text, f, scope) !== (v === "" && f.type !== "chain" && fmt === "json" ? undefined : v)) throw new Error(`${f.key}: could not be written safely`);
    if (fmt === "json") JSON.parse(text);
    const backup = before === undefined ? "" : await keepBackups(file);
    await replaceRegularFile(file, text, await previousFile(file, before !== undefined));
    return { ok: true, message: `updated ${done.join(", ")}${backup ? ` (backup ${backup})` : ""}` };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message.slice(0, 140) : "error" };
  }
}

// ---------- model and provider catalog ----------

interface Option {
  id: string;
  name: string;
  /** providers: the API address from the catalog, when it lists one. */
  baseUrl?: string;
  /** providers: the agent already holds a login or key for it. */
  connected?: boolean;
}

const CLAUDE_MODELS: Option[] = [
  { id: "default", name: "default (ikuti akun)" },
  { id: "sonnet", name: "Sonnet (alias terbaru)" },
  { id: "opus", name: "Opus (alias terbaru)" },
  { id: "haiku", name: "Haiku (alias terbaru)" },
  { id: "opusplan", name: "Opus untuk rencana, Sonnet untuk eksekusi" },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
];

async function readJson(file: string): Promise<unknown> {
  return JSON.parse((await readFile(file, "utf8")).replace(/^﻿/, ""));
}

function runCli(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 << 20, windowsHide: true, env: fastStartEnv() }, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const cap = (xs: Option[]): Option[] => xs.slice(0, 600);
const byName = (a: Option, b: Option): number => a.name.localeCompare(b.name);

// `openclaw models list --all` talks to the gateway. One screen used to run it
// once per provider. Keep a successful result so the follow-up is a filter.
const OPENCLAW_CATALOG_MS = 60_000;
let openclawCatalog: { at: number; list: Option[] } | undefined;

export function primeOpenclawCatalog(list: Array<Pick<Option, "id" | "name">>, at = Date.now()): void {
  openclawCatalog = { at, list: list.map((x) => ({ id: x.id, name: x.name })) };
}

export function clearOpenclawCatalog(): void {
  openclawCatalog = undefined;
}

async function openclawModelCatalog(file: string | undefined): Promise<Option[]> {
  const now = Date.now();
  if (openclawCatalog && now - openclawCatalog.at < OPENCLAW_CATALOG_MS) return openclawCatalog.list;
  let list: Option[] = [];
  try {
    const out = JSON.parse(await runCli("openclaw", ["models", "list", "--all", "--json"], 40_000)) as { models?: Array<{ key?: string; name?: string }> };
    list = (out.models ?? []).filter((m) => m.key).map((m) => ({ id: m.key!, name: m.name ? `${m.name} (${m.key})` : m.key! }));
  } catch {
    list = [];
  }
  if (list.length > 0) {
    openclawCatalog = { at: now, list };
    return list;
  }
  const doc = file === undefined ? undefined : (JSON.parse((await readText(file)) ?? "{}") as { agents?: { defaults?: { models?: unknown } } });
  const ms = doc?.agents?.defaults?.models;
  return (Array.isArray(ms) ? ms : Object.keys((ms as object) ?? {})).filter((x): x is string => typeof x === "string").map((id) => ({ id, name: id }));
}

const HERMES_CATALOG_FILE = "models_dev_cache.json";
const MODELS_DEV_URL = "https://models.dev/api.json";
const CATALOG_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[^\s]*)?$/;
const CATALOG_MAX_BYTES = 2_000_000;
const CATALOG_HOPS = 2;

/** A catalog URL the machine may download: https, no credentials, and not a local or private address. */
export function catalogUrlAllowed(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || !CATALOG_URL.test(raw)) return false;
  return !isBlockedHostname(u.hostname) && !isBlockedAddress(u.hostname);
}

interface HermesCatalog {
  [id: string]: { name?: string; api?: string; models?: Record<string, { name?: string }> };
}

function asHermesCatalog(v: unknown): HermesCatalog | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length === 0) return undefined;
  return v as HermesCatalog;
}

type CatalogFetch = (url: string) => Promise<unknown>;

async function defaultHermesCatalogFetch(url: string): Promise<unknown> {
  return fetchCatalogDocument(url, (input, init) => fetch(input, init));
}

/** Download one catalog document. Redirects are checked again, and the body is capped. */
export async function fetchCatalogDocument(url: string, fetchFn: (input: string, init?: RequestInit) => Promise<Response>, maxBytes = CATALOG_MAX_BYTES): Promise<unknown> {
  if (!catalogUrlAllowed(url)) throw new Error("catalog url refused");
  let current = url;
  for (let hop = 0; hop < CATALOG_HOPS; hop++) {
    const res = await fetchFn(current, { redirect: "manual", signal: AbortSignal.timeout(25_000), headers: { accept: "application/json" } });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error("catalog redirect refused");
      const next = new URL(loc, current).href;
      if (!catalogUrlAllowed(next)) throw new Error("catalog redirect refused");
      current = next;
      continue;
    }
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value.byteLength;
      if (total > maxBytes) throw new Error("catalog is too large");
      chunks.push(step.value);
    }
    const text = new TextDecoder().decode(Buffer.concat(chunks));
    return JSON.parse(text) as unknown;
  }
  throw new Error("catalog redirect refused");
}

let hermesCatalogFetch: CatalogFetch = defaultHermesCatalogFetch;
const hermesCatalogJobs = new Map<string, Promise<HermesCatalog | undefined>>();

/** Tests replace the download. Pass undefined to restore the live models.dev fetch. */
export function setHermesCatalogFetch(fn: CatalogFetch | undefined): void {
  hermesCatalogFetch = fn ?? defaultHermesCatalogFetch;
  hermesCatalogJobs.clear();
}

async function readHermesCatalogFile(file: string): Promise<HermesCatalog | undefined> {
  return asHermesCatalog(await readJson(file).catch(() => undefined));
}

/** Hermes keeps its provider list in models_dev_cache.json and only downloads it on first use. */
async function hermesModelCatalog(dir: string | undefined, configFile: string | undefined): Promise<HermesCatalog | undefined> {
  if (dir === undefined) return undefined;
  const file = join(dir, HERMES_CATALOG_FILE);
  const have = await readHermesCatalogFile(file);
  if (have) return have;
  let job = hermesCatalogJobs.get(dir);
  if (!job) {
    job = fillHermesCatalog(file, configFile).finally(() => hermesCatalogJobs.delete(dir));
    hermesCatalogJobs.set(dir, job);
  }
  return job;
}

async function fillHermesCatalog(file: string, configFile: string | undefined): Promise<HermesCatalog | undefined> {
  const again = await readHermesCatalogFile(file);
  if (again) return again;
  const text = configFile === undefined ? undefined : await readText(configFile);
  const custom = text === undefined ? undefined : yamlGet(text, ["models_dev", "url"]);
  if (typeof custom === "string" && custom !== "" && !catalogUrlAllowed(custom)) return undefined;
  const url = typeof custom === "string" && catalogUrlAllowed(custom) ? custom : MODELS_DEV_URL;
  let data: unknown;
  try {
    data = await hermesCatalogFetch(url);
  } catch {
    return undefined;
  }
  const cat = asHermesCatalog(data);
  if (!cat) return undefined;
  try {
    await replaceRegularFile(file, JSON.stringify(cat));
  } catch {
    // A catalog that cannot be saved is still usable for this call.
  }
  return cat;
}

/**
 * What can be picked for the "provider" and "model" fields on this machine,
 * from the agent's own catalog files or CLI. With a provider id the models of
 * that provider are listed; without one, the providers. Never throws.
 */
export async function listAgentModels(runtime: AgentRuntime, file: string | undefined, providerId?: string): Promise<ConfigResult> {
  const done = (options: Option[], source: string): ConfigResult => ({ ok: true, message: `${options.length} dari ${source}`, content: JSON.stringify({ provider: providerId ?? null, source, options: cap(options) }) });
  try {
    const dir = file === undefined ? undefined : dirname(file);
    if (runtime === "claude") return providerId === undefined ? done([{ id: "anthropic", name: "Claude (langganan)" }, { id: "anthropic-console", name: "Anthropic Console (API)" }], "daftar bawaan") : done(CLAUDE_MODELS, "daftar bawaan");
    if (runtime === "codex") {
      const cache = dir === undefined ? undefined : ((await readJson(join(dir, "models_cache.json")).catch(() => undefined)) as { models?: Array<{ slug?: string; display_name?: string; visibility?: string }> } | undefined);
      const models = (cache?.models ?? []).filter((m) => m.slug && m.visibility !== "hide").map((m) => ({ id: m.slug!, name: m.display_name ?? m.slug! }));
      if (providerId !== undefined) return done(models, "cache model Codex");
      const text = file === undefined ? undefined : await readText(file);
      const custom = [...(text ?? "").matchAll(/^\s*\[model_providers\.([A-Za-z0-9_-]+)\]/gm)].map((m) => ({ id: m[1]!, name: m[1]! }));
      return done([{ id: "openai", name: "OpenAI" }, ...custom], "config Codex");
    }
    if (runtime === "hermes") {
      const cat = await hermesModelCatalog(dir, file);
      if (!cat) return { ok: false, message: "katalog model Hermes tidak ditemukan di mesin ini dan tidak bisa diunduh" };
      if (providerId === undefined) {
        // Providers the agent is already logged in to (e.g. xai-oauth) are not always in the public catalog.
        const auth = (dir === undefined ? undefined : await readJson(join(dir, "auth.json")).catch(() => undefined)) as { credential_pool?: Record<string, unknown> } | undefined;
        const have = new Set(Object.keys(auth?.credential_pool ?? {}));
        const extra = Object.keys(auth?.credential_pool ?? {}).filter((id) => PROVIDER_ID.test(id) && !(id in cat)).map((id) => ({ id, name: `${id} (akun tersambung)` }));
        return done([...Object.entries(cat).map(([id, p]) => ({ id, name: p.name ?? id, ...(typeof p.api === "string" && catalogUrlAllowed(p.api) ? { baseUrl: p.api } : {}), ...(have.has(id) || have.has(`${id}-oauth`) ? { connected: true } : {}) })), ...extra.map((x) => ({ ...x, connected: true }))].sort(byName), "katalog Hermes");
      }
      const p = cat[providerId] ?? cat[providerId.replace(/-oauth$/, "")];
      return done(Object.entries(p?.models ?? {}).map(([id, m]) => ({ id, name: m.name ?? id })).sort(byName), "katalog Hermes");
    }
    // openclaw: one catalog for the whole screen; a provider id only filters it.
    const list = await openclawModelCatalog(file);
    if (providerId === undefined) {
      const seen = new Map<string, Option>();
      for (const m of list) {
        const p = m.id.split("/")[0]!;
        if (!seen.has(p)) seen.set(p, { id: p, name: p });
      }
      return done([...seen.values()].sort(byName), "OpenClaw");
    }
    return done(list.filter((m) => m.id.startsWith(`${providerId}/`)), "OpenClaw");
  } catch (e) {
    return { ok: false, message: `cannot list models: ${e instanceof Error ? e.message.slice(0, 100) : "error"}` };
  }
}

// ---------- whole-file editing with secrets kept out of sight ----------

const SECRET_KEY = /(api[_-]?key|token|secret|passw(or)?d|credential|private[_-]?key|bearer|authorization|oauth|client[_-]?id)/i;
const KV_LINE = /^(\s*(?:- )?"?([A-Za-z0-9_.-]+)"?\s*[:=]\s*)(.+?)(,?)(\s+#.*)?(\r?)$/;
const BLOCK_HEAD = /^(\s*)"?([A-Za-z0-9_.-]+)"?\s*:\s*[|>][+-]?\d*\s*(?:#.*)?$/;
const KEPT = /__KEPT_SECRET_(\d+)__/;
const KEPT_LINE = /^(\s*)"?__KEPT_SECRET_(\d+)__"?\s*$/;
const KEPT_VALUE = /^(\s*(?:- )?"?([A-Za-z0-9_.-]+)"?\s*[:=]\s*)"?__KEPT_SECRET_(\d+)__"?(,?)(\s+#.*)?(\r?)$/;

interface KeptSecret {
  block: boolean;
  key?: string;
  /** Exact original text that replaces the placeholder on a line. */
  value: string;
  /** A YAML list item, restored only on a "- value" line. */
  list?: boolean;
}

function maskable(line: string): RegExpExecArray | null {
  const m = KV_LINE.exec(line);
  if (!m || !SECRET_KEY.test(m[2]!)) return null;
  const v = m[3]!.trim();
  if (v === "" || v === "[" || v === "{" || /^[|>]/.test(v) || KEPT.test(v) || v === "null" || v === "true" || v === "false") return null;
  return m;
}

const INLINE_ASSIGN = /([{\s,])("?)([A-Za-z0-9_.-]+)\2(\s*[:=]\s*)("(?:\\.|[^"\n])*"|'(?:\\.|[^'\n])*'|[^\s,}\]#]+)/g;
const INLINE_KEPT = /([{\s,])("?)([A-Za-z0-9_.-]+)\2(\s*[:=]\s*)"?__KEPT_SECRET_(\d+)__"?/g;
const LIST_KEPT = /^(\s*-\s+)"?__KEPT_SECRET_(\d+)__"?(.*)$/;

function maskInlineAssignments(line: string, hide: (secret: KeptSecret) => number): string {
  if (!line.includes("{")) return line;
  return line.replace(INLINE_ASSIGN, (all, pre: string, q: string, key: string, sep: string, val: string) => {
    const trimmed = val.trim();
    if (!SECRET_KEY.test(key) || KEPT.test(trimmed) || trimmed === "" || trimmed === "null" || trimmed === "true" || trimmed === "false") return all;
    const n = hide({ block: false, key, value: trimmed });
    return `${pre}${q}${key}${q}${sep}"__KEPT_SECRET_${n}__"`;
  });
}

function indentWidth(line: string): number {
  return (/^[ \t]*/.exec(line)?.[0] ?? "").length;
}

function scanJsonSecrets(text: string): { masked: string; kept: KeptSecret[] } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (doc === null || typeof doc !== "object") return undefined;
  const kept: KeptSecret[] = [];
  const hide = (key: string, value: string): string => {
    const n = kept.length;
    kept.push({ block: false, key, value });
    return `__KEPT_SECRET_${n}__`;
  };
  const walk = (node: unknown, key: string | undefined): unknown => {
    if (typeof node === "string") {
      if (key !== undefined && SECRET_KEY.test(key) && node !== "") return hide(key, node);
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => {
        if (typeof item === "string" && key !== undefined && SECRET_KEY.test(key) && item !== "") return hide(key, item);
        return walk(item, key);
      });
    }
    if (typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = walk(v, k);
      return out;
    }
    return node;
  };
  const masked = JSON.stringify(walk(doc, undefined), null, 2);
  return { masked: text.endsWith("\n") ? `${masked}\n` : masked, kept };
}

function restoreJsonSecrets(edited: string, kept: KeptSecret[]): string {
  let doc: unknown;
  try {
    doc = JSON.parse(edited);
  } catch {
    throw new Error("the settings text is not valid JSON");
  }
  const walk = (node: unknown, key: string | undefined): unknown => {
    if (typeof node === "string") {
      const mark = /^__KEPT_SECRET_(\d+)__$/.exec(node);
      if (!mark) return node;
      const secret = kept[Number(mark[1])];
      if (!secret || secret.block || secret.key !== key) throw new Error("a protected value was moved off its setting");
      return secret.value;
    }
    if (Array.isArray(node)) return node.map((item) => walk(item, key));
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = walk(v, k);
      return out;
    }
    return node;
  };
  const text = JSON.stringify(walk(doc, undefined), null, 2);
  return edited.endsWith("\n") ? `${text}\n` : text;
}

/** Masked text plus the secret each placeholder stands for, in placeholder order. */
function scanSecrets(text: string): { masked: string; kept: KeptSecret[] } {
  const asJson = scanJsonSecrets(text);
  if (asJson !== undefined) return asJson;
  const lines = text.split("\n");
  const kept: KeptSecret[] = [];
  const out: string[] = [];
  const hide = (secret: KeptSecret): number => {
    const n = kept.length;
    kept.push(secret);
    return n;
  };
  let listKey: { indent: number; key: string } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (listKey !== undefined) {
      if (line.trim() !== "" && indentWidth(line) <= listKey.indent) listKey = undefined;
      else if (line.trim() !== "") {
        const item = /^(\s*-\s+)(\S.*?)(\s+#.*)?(\r?)$/.exec(line);
        if (item) {
          const n = hide({ block: false, key: listKey.key, value: item[2]!.trim(), list: true });
          out.push(`${item[1]}"__KEPT_SECRET_${n}__"${item[3] ?? ""}${item[4] ?? ""}`);
          continue;
        }
        out.push(maskInlineAssignments(line, hide));
        continue;
      }
    }
    const bare = /^(\s*)"?([A-Za-z0-9_.-]+)"?\s*:\s*(\r?)$/.exec(line);
    if (bare && SECRET_KEY.test(bare[2]!)) {
      listKey = { indent: bare[1]!.length, key: bare[2]! };
      out.push(line);
      continue;
    }
    const block = BLOCK_HEAD.exec(line);
    if (block && SECRET_KEY.test(block[2]!)) {
      const indent = block[1]!.length;
      out.push(line);
      for (i += 1; i < lines.length; i++) {
        const next = lines[i]!;
        if (next.trim() === "") {
          out.push(next);
          continue;
        }
        if (indentWidth(next) <= indent) {
          i -= 1;
          break;
        }
        const pad = /^[ \t]*/.exec(next)?.[0] ?? "";
        const n = hide({ block: true, value: next.slice(pad.length) });
        out.push(`${pad}"__KEPT_SECRET_${n}__"`);
      }
      continue;
    }
    const m = maskable(line);
    const key = m?.[2];
    if (m && key !== undefined) {
      const n = hide({ block: false, key, value: m[3]!.trim() });
      out.push(`${m[1]}"__KEPT_SECRET_${n}__"${m[4]}${m[5] ?? ""}${m[6]}`);
    } else out.push(maskInlineAssignments(line, hide));
  }
  return { masked: out.join("\n"), kept };
}

/** The file's text with the value of every secret-looking setting replaced by a numbered placeholder. */
function maskSecrets(text: string): string {
  return scanSecrets(text).masked;
}

/** Hides secret-looking values before text leaves this machine. Placeholders are not reversible here. */
export function redactSecrets(text: string): string {
  return maskSecrets(text);
}

/** Puts each placeholder back only where it was masked. A placeholder moved onto another key is refused. */
function restoreSecrets(edited: string, original: string): string {
  const kept = scanSecrets(original).kept;
  if (scanJsonSecrets(original) !== undefined) return restoreJsonSecrets(edited, kept);
  return edited
    .split("\n")
    .map((line) => {
      const block = KEPT_LINE.exec(line);
      if (block) {
        const secret = kept[Number(block[2])];
        if (!secret?.block) throw new Error("a protected value was changed or removed in a way that cannot be restored");
        return `${block[1]}${secret.value}`;
      }
      const item = LIST_KEPT.exec(line);
      if (item) {
        const secret = kept[Number(item[2])];
        if (!secret?.list || secret.key === undefined) throw new Error("a protected value was moved off its setting");
        return `${item[1]}${secret.value}${item[3] ?? ""}`;
      }
      const inline = KEPT_VALUE.exec(line);
      if (inline) {
        const secret = kept[Number(inline[3])];
        if (!secret || secret.block || secret.list || secret.key !== inline[2]) throw new Error("a protected value was moved off its setting");
        return `${inline[1]}${secret.value}${inline[4]}${inline[5] ?? ""}${inline[6]}`;
      }
      if (INLINE_KEPT.test(line)) {
        return line.replace(INLINE_KEPT, (all, pre: string, q: string, key: string, sep: string, num: string) => {
          const secret = kept[Number(num)];
          if (!secret || secret.block || secret.list || secret.key !== key) throw new Error("a protected value was moved off its setting");
          return `${pre}${q}${key}${q}${sep}${secret.value}`;
        });
      }
      if (KEPT.test(line)) throw new Error("a protected value was moved off its setting");
      return line;
    })
    .join("\n");
}

function lightSyntax(runtime: AgentRuntime, text: string): void {
  if (FORMAT[runtime] === "json") {
    JSON.parse(text);
    return;
  }
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (FORMAT[runtime] === "yaml" && /^ *\t/.test(l)) throw new Error(`line ${i + 1}: YAML cannot be indented with a tab`);
    if (FORMAT[runtime] === "toml" && /^\s*\[[^\]]*$/.test(l)) throw new Error(`line ${i + 1}: unclosed table header`);
  }
}

/** The settings file as text, protected values hidden. */
export async function readRawConfig(runtime: AgentRuntime, file: string | undefined): Promise<ConfigResult> {
  if (file === undefined) return { ok: false, message: "this machine has no settings file for this agent" };
  try {
    const text = await readText(file);
    if (text === undefined) return { ok: true, message: "file does not exist yet", content: "" };
    return { ok: true, message: "read", content: maskSecrets(text) };
  } catch (e) {
    return { ok: false, message: `cannot read settings: ${e instanceof Error ? e.message.slice(0, 100) : "error"}` };
  }
}

/** Replaces the whole file after the syntax check, keeping a backup. */
export async function writeRawConfig(runtime: AgentRuntime, file: string | undefined, edited: string): Promise<ConfigResult> {
  if (file === undefined) return { ok: false, message: "this machine has no settings file for this agent" };
  try {
    const before = await readText(file);
    const text = restoreSecrets(edited, before ?? "");
    if (text === before) return { ok: true, message: "no change" };
    lightSyntax(runtime, text);
    const backup = before === undefined ? "" : await keepBackups(file);
    await replaceRegularFile(file, text, await previousFile(file, before !== undefined));
    return { ok: true, message: `file replaced${backup ? ` (backup ${backup})` : ""}` };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message.slice(0, 140) : "error" };
  }
}
