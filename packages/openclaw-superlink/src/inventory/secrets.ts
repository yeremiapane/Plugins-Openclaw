import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, stat, type FileHandle } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { fastStartEnv } from "./cliEnv.js";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { AgentRuntime } from "../hub-client/types.js";
import { OAUTH_PROVIDERS, type ConfigResult } from "./agentconfig.js";

/**
 * Provider credentials travel sealed to this machine: the dashboard encrypts
 * with the public key below, so the Hub only ever carries ciphertext. The
 * private key never leaves the settings directory (mode 0600).
 *
 * Sealed format (base64): ephemeral X25519 public key (32) | nonce (12) | AES-256-GCM ciphertext+tag.
 * Key = HKDF-SHA256(shared secret, salt = ephemeral pub | recipient pub, info = INFO).
 */
export const SEAL_INFO = "superlink-model-key-v1";
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");
const KEY_FILE = ".superlink-secret-key.pem";

const noFollow = constants.O_NOFOLLOW ?? 0;

async function lockDown(fh: FileHandle, dir: string): Promise<void> {
  await fh.chmod(0o600);
  if (process.getuid?.() === 0) {
    const st = await stat(dir);
    await fh.chown(st.uid, st.gid);
  }
}

// writeKeyExclusive creates the key on this file descriptor. An existing symlink
// is refused. chmod and chown run on the descriptor, so they cannot follow a link.
async function writeKeyExclusive(file: string, pem: string, dir: string): Promise<void> {
  try {
    const fh = await open(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600);
    try {
      await fh.writeFile(pem);
      await lockDown(fh, dir);
    } finally {
      await fh.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const st = await lstat(file);
    if (!st.isFile()) throw new Error("secret key path is not a regular file");
    const fh = await open(file, constants.O_RDONLY | noFollow);
    try {
      await lockDown(fh, dir);
    } finally {
      await fh.close();
    }
  }
}

async function loadKey(dir: string): Promise<KeyObject> {
  const file = join(dir, KEY_FILE);
  try {
    return createPrivateKey(await readFile(file));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const { privateKey } = generateKeyPairSync("x25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  await writeKeyExclusive(file, typeof pem === "string" ? pem : pem.toString(), dir);
  return createPrivateKey(await readFile(file)); // re-read so two racing writers agree
}

function rawPublic(priv: KeyObject): Buffer {
  const der = createPublicKey(priv).export({ type: "spki", format: "der" });
  return der.subarray(der.length - 32);
}

/** This machine's public key (base64) and a short fingerprint to compare in the dashboard. */
export async function secretKeyInfo(configFile: string | undefined): Promise<ConfigResult> {
  if (configFile === undefined) return { ok: false, message: "this machine has no settings directory for this agent" };
  try {
    const pub = rawPublic(await loadKey(dirname(configFile)));
    const fp = createHash("sha256").update(pub).digest("hex").slice(0, 16);
    return { ok: true, message: `public key ${fp}`, content: JSON.stringify({ publicKey: pub.toString("base64"), fingerprint: fp }) };
  } catch (e) {
    return { ok: false, message: `cannot prepare key: ${e instanceof Error ? e.message.slice(0, 80) : "error"}` };
  }
}

/** Opens a sealed credential. Throws on any tampering or a wrong key. */
export async function openSealed(configFile: string, sealedB64: string): Promise<string> {
  const priv = await loadKey(dirname(configFile));
  const buf = Buffer.from(sealedB64, "base64");
  if (buf.length < 32 + 12 + 16 + 1 || buf.length > 2048) throw new Error("sealed credential is malformed");
  const eph = buf.subarray(0, 32);
  const nonce = buf.subarray(32, 44);
  const ct = buf.subarray(44);
  const shared = diffieHellman({ privateKey: priv, publicKey: createPublicKey({ key: Buffer.concat([SPKI_X25519, eph]), format: "der", type: "spki" }) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.concat([eph, rawPublic(priv)]), SEAL_INFO, 32));
  const d = createDecipheriv("aes-256-gcm", key, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  return Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]).toString("utf8");
}

const PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** `-p <profile>` when the settings file lives in a Hermes profile directory. */
export function hermesProfileFlag(configFile: string | undefined): string[] {
  if (configFile === undefined) return [];
  const id = basename(dirname(configFile));
  if (basename(dirname(dirname(configFile))) !== "profiles" || id === "default" || !PROFILE_ID.test(id)) return [];
  return ["-p", id];
}
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._@+-]{0,63}$/;

export type Owner = { uid: number; gid: number; home: string };

/** Run the agent's own CLI as the owner of its settings directory, so files it rewrites keep their owner. */
export async function asOwner(configFile: string): Promise<Owner | undefined> {
  const st = await stat(dirname(configFile));
  return process.getuid?.() === 0 && st.uid !== 0 ? { uid: st.uid, gid: st.gid, home: dirname(configFile) } : undefined;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g;
export const clean = (out: string, secret?: string): string => (secret ? out.split(secret).join("[key]") : out).replace(ANSI, "");
export const tidy = (out: string, secret?: string): string => clean(out, secret).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("⚠")).slice(-2).join(" | ").slice(0, 140);

/** Runs a CLI to completion. `stdin` (when given) is written then closed, so a secret never appears in argv. */
export function run(cmd: string, args: string[], opts: { timeoutMs: number; stdin?: string; as?: Owner | undefined; cwd?: string; maxOut?: number; exitGraceMs?: number }): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    let timedOut = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (code: number): void => {
      if (!done) {
        done = true;
        for (const t of timers) clearTimeout(t);
        resolve({ code, out });
      }
    };
    const grace = opts.exitGraceMs ?? 3_000;
    const child = spawn(cmd, args, { stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"], windowsHide: true, ...(opts.cwd ? { cwd: opts.cwd } : {}), env: fastStartEnv(opts.as ? { ...process.env, HOME: opts.as.home } : process.env, opts.as), ...(opts.as ? { uid: opts.as.uid, gid: opts.as.gid } : {}) });
    // The time limit must end the call even when a helper the CLI started keeps the output pipes open (an installer
    // stuck on disk does this): "close" would then never fire and the command would stay claimed for ever.
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      timers.push(setTimeout(() => child.kill("SIGKILL"), grace));
      timers.push(setTimeout(() => finish(124), grace * 2));
    }, opts.timeoutMs);
    timers.push(timer);
    // The CLI itself has ended; give its output a moment to drain, then stop waiting for helpers that outlived it.
    child.on("exit", (code) => {
      timers.push(setTimeout(() => finish(timedOut ? 124 : (code ?? 1)), grace));
    });
    const take = (b: Buffer): void => {
      out = (out + b.toString("utf8")).slice(-(opts.maxOut ?? 20_000));
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", (e) => {
      clearTimeout(timer);
      out += `\n${e.message}`;
      finish(127);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(timedOut ? 124 : (code ?? 1));
    });
    if (opts.stdin !== undefined) child.stdin?.end(opts.stdin);
  });
}

function parseRequest(content: string): { provider?: unknown; label?: unknown; sealed?: unknown; loginId?: unknown; code?: unknown } | undefined {
  try {
    const v = JSON.parse(content) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Which provider ids each agent can take a credential or login for. Hermes accepts any id from its catalog. */
const FIXED_PROVIDERS: Partial<Record<AgentRuntime, string[]>> = {
  codex: ["openai"],
  claude: ["anthropic", "anthropic-console"],
};

/**
 * Registers a provider API key with the agent through its own CLI. The key is
 * opened here, handed to the CLI (stdin where it reads it, otherwise its flag),
 * and is removed from anything reported back.
 */
export async function installModelCredential(runtime: AgentRuntime, configFile: string | undefined, content: string): Promise<ConfigResult> {
  if (configFile === undefined) return { ok: false, message: "this machine has no settings directory for this agent" };
  const req = parseRequest(content);
  if (!req) return { ok: false, message: "invalid request" };
  const provider = req.provider;
  const label = req.label === undefined || req.label === "" ? undefined : req.label;
  if (typeof provider !== "string" || !PROVIDER_RE.test(provider)) return { ok: false, message: "invalid provider id" };
  if (label !== undefined && (typeof label !== "string" || !LABEL_RE.test(label))) return { ok: false, message: "invalid label" };
  if (typeof req.sealed !== "string") return { ok: false, message: "credential missing" };
  if (runtime === "claude") return { ok: false, message: "Claude Code has no command to store an API key; use the login (Anthropic Console) instead" };
  if (runtime !== "hermes" && runtime !== "codex" && runtime !== "openclaw") return { ok: false, message: `installing a model credential is not supported for ${runtime}` };
  const fixed = FIXED_PROVIDERS[runtime];
  if (fixed && !fixed.includes(provider)) return { ok: false, message: `this agent accepts a key only for: ${fixed.join(", ")}` };
  let key: string;
  try {
    key = await openSealed(configFile, req.sealed);
  } catch {
    return { ok: false, message: "could not open the credential (was it sealed to this machine's current key?)" };
  }
  if (key.length < 8 || key.length > 400 || /[\s\x00-\x1f]/.test(key)) return { ok: false, message: "the key does not look like an API key" };
  const as = await asOwner(configFile);
  if (runtime === "codex") {
    const r = await run("codex", ["login", "--with-api-key"], { timeoutMs: 60_000, stdin: `${key}\n`, as });
    const t = tidy(r.out, key);
    return r.code === 0 ? { ok: true, message: `credential added for ${provider}${t ? ` - ${t}` : ""}` } : { ok: false, message: `codex refused it: ${t || "error"}` };
  }
  if (runtime === "openclaw") return openclawInstall(configFile, provider, label as string | undefined, key, as);
  // A key that came from an environment variable (.env) is the first credential Hermes tries; adding a second one
  // to the pool would never be used while that stale value exists. Update the variable itself in that case.
  const profile = hermesProfileFlag(configFile);
  const envName = await hermesEnvSource(provider, as, profile);
  if (envName !== undefined) {
    const s = await run("hermes", [...profile, "config", "set", envName, key], { timeoutMs: 60_000, as });
    const st = tidy(s.out, key);
    return s.code === 0 ? { ok: true, message: `key for ${provider} saved in ${envName}${st ? ` - ${st}` : ""}` } : { ok: false, message: `hermes refused it: ${st || "error"}` };
  }
  const args = [...profile, "auth", "add", provider, "--type", "api-key", "--api-key", key, ...(label ? ["--label", label as string] : [])];
  const r = await run("hermes", args, { timeoutMs: 60_000, as });
  const t = tidy(r.out, key);
  return r.code === 0 ? { ok: true, message: `credential added for ${provider}${t ? ` - ${t}` : ""}` } : { ok: false, message: `hermes refused it: ${t || "error"}` };
}

/** The environment variable Hermes reads this provider's key from, when its credential list shows one (`env:NAME`). */
export function parseEnvSource(listing: string, provider: string): string | undefined {
  let inBlock = false;
  for (const ln of clean(listing).split(/\r?\n/)) {
    const head = /^(\S+) \(\d+ credentials?\):/.exec(ln);
    if (head) {
      inBlock = head[1] === provider;
      continue;
    }
    if (inBlock) {
      const m = /\bapi_key\b.*\benv:([A-Z][A-Z0-9_]{2,63})\b/.exec(ln);
      if (m) return m[1];
    }
  }
  return undefined;
}

async function hermesEnvSource(provider: string, as: Awaited<ReturnType<typeof asOwner>>, profile: string[]): Promise<string | undefined> {
  const r = await run("hermes", [...profile, "auth", "list"], { timeoutMs: 60_000, as });
  return r.code === 0 ? parseEnvSource(r.out, provider) : undefined;
}

/** OpenClaw's auth commands need an explicit agent when several exist: use the configured default, else "main". */
async function openclawAgent(configFile: string): Promise<string> {
  try {
    const list = ((JSON.parse(await readFile(configFile, "utf8")) as { agents?: { list?: { id?: unknown; default?: unknown }[] } }).agents?.list) ?? [];
    const id = (list.find((a) => a.default === true) ?? list[0])?.id;
    return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : "main";
  } catch {
    return "main";
  }
}

async function openclawInstall(configFile: string, provider: string, label: string | undefined, key: string, as: Owner | undefined): Promise<ConfigResult> {
  const agent = await openclawAgent(configFile);
  const slug = label ? label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) : "";
  const args = ["--no-color", "models", "auth", "paste-api-key", "--agent", agent, "--provider", provider, ...(slug ? ["--profile-id", `${provider}:${slug}`] : [])];
  const r = await run("openclaw", args, { timeoutMs: 90_000, stdin: `${key}\n`, as });
  const t = tidy(r.out, key);
  return r.code === 0 ? { ok: true, message: `credential added for ${provider}${t ? ` - ${t}` : ""}` } : { ok: false, message: `openclaw refused it: ${t || "error"}` };
}

// ---- OAuth device login -------------------------------------------------

interface Login {
  provider: string;
  status: "waiting" | "done" | "failed";
  message: string;
  url?: string | undefined;
  code?: string | undefined;
  /** latest terminal QR picture, refreshed as the CLI redraws it */
  screen?: string | undefined;
  qr?: boolean;
  /** the wizard already said the device is linked; the QR must not be shown again */
  paired?: boolean;
  needsCode: boolean;
  /** what the CLI is asking for, read from its own output */
  hint?: "callback" | "code" | "client" | "token" | "wait";
  at: number;
  kill: () => void;
  send: (text: string) => void;
}
const logins = new Map<string, Login>();
const LOGIN_MAX_MS = 10 * 60_000;

export interface LoginSpec {
  /** the CLI draws a QR code in the terminal instead of printing an address */
  qr?: boolean;
  cmd: string;
  args: string[];
  /** the CLI waits for the approval code to be pasted back (no device flow) */
  needsCode: boolean;
  /** answers written to the CLI's input as soon as it starts (for prompts that have a safe fixed answer) */
  stdin?: string;
  /** the CLI may spend minutes preparing (installing a bridge) before it shows anything: keep it running and let the caller poll */
  patient?: boolean;
  /** when set, exit code 0 is not enough: the output has to show that the login really finished */
  confirm?: (out: string, code: number) => boolean;
  /** replaces the raw CLI tail when a login fails for a reason the person can act on */
  failMessage?: (out: string) => string | undefined;
}

function loginSpec(runtime: AgentRuntime, provider: string, label: string | undefined, agent: string): LoginSpec | string {
  // OpenClaw only logs in on a terminal, so it runs under `script`, which supplies one.
  if (runtime === "openclaw") return { ...inPty(`openclaw --no-color models auth login --agent ${agent} --provider ${provider} --device-code`), needsCode: false };
  if (runtime === "hermes" && !OAUTH_PROVIDERS.hermes.some((p) => p.id === provider)) {
    const hint = OAUTH_PROVIDERS.hermes.find((p) => p.id.startsWith(`${provider}-`) || provider.startsWith(p.id));
    return `${provider} has no OAuth login in Hermes${hint ? ` - did you mean ${hint.id}?` : ""} (OAuth: ${OAUTH_PROVIDERS.hermes.map((p) => p.id).join(", ")}); use an API key for it`;
  }
  if (runtime === "hermes") return { cmd: "hermes", args: ["auth", "add", provider, "--type", "oauth", "--no-browser", ...(label ? ["--label", label] : [])], needsCode: false };
  if (runtime === "codex") return provider === "openai" ? { cmd: "codex", args: ["login", "--device-auth"], needsCode: false } : "codex logs in to openai only";
  if (runtime === "claude") {
    if (provider === "anthropic") return { cmd: "claude", args: ["auth", "login", "--claudeai"], needsCode: true };
    if (provider === "anthropic-console") return { cmd: "claude", args: ["auth", "login", "--console"], needsCode: true };
    return "claude logs in as anthropic (subscription) or anthropic-console (API billing)";
  }
  return `provider login is not supported for ${runtime} yet`;
}

/**
 * A reply the operator can send back to a waiting login: a short device code, or the loopback
 * OAuth redirect the browser failed to open (Hermes reads the code and state from that URL).
 */
/**
 * What a login CLI is asking for, taken from its own text. One rule covers MCP servers and model
 * OAuth (Claude subscription included): a loopback callback, a code to paste, a missing OAuth app,
 * or a token. Nothing here is a list of providers.
 */
export function loginHint(raw: string): "callback" | "code" | "client" | "token" | "wait" {
  const text = raw.replace(/\x1b\[[0-9;]*m/g, "");
  if (/no registration endpoint|configure oauth\.client_id/i.test(text)) return "client";
  if (/127\.0\.0\.1|localhost:\d|\[::1\]|\/callback\?|paste the full url|paste (this|the) redirect/i.test(text)) return "callback";
  if (/paste code here|paste the (authorization |oauth |sign-in )?code/i.test(text)) return "code";
  if (/\b(api[_ -]?key|personal access token|bearer token)\b/i.test(text)) return "token";
  return "wait";
}

export function loginReplyAccepted(value: string): boolean {
  if (value.length < 4 || value.length > 2000 || /[\u0000-\u001f]/.test(value)) return false;
  if (/^[A-Za-z0-9#_.~-]{4,300}$/.test(value)) return true;
  let query = value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    let u: URL;
    try {
      u = new URL(value);
    } catch {
      return false;
    }
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (u.protocol !== "http:" || u.username !== "" || u.password !== "" || (host !== "127.0.0.1" && host !== "localhost" && host !== "::1")) return false;
    query = u.search.length > 0 ? u.search : value;
  }
  return /(?:^|[?&])code=[^&\s]{4,}/.test(query) || /(?:^|[?&])error=[^&\s]+/.test(query);
}

/** The address and one-time code a login CLI printed (colors and links stripped). */
export function parseLoginOutput(raw: string): { url?: string; code?: string } {
  const out = clean(raw);
  const url = /https:\/\/[^\s"'<>\x00-\x1f]{8,400}/.exec(out)?.[0];
  if (!url) return {};
  const code = /code[^\n:]*[:\n]\s*([A-Z0-9]{3,6}-[A-Z0-9]{3,8})\b/i.exec(out)?.[1] ?? /[?&]user_code=([A-Za-z0-9-]{4,24})/.exec(url)?.[1] ?? /^\s*Code:\s*([A-Za-z0-9-]{4,32})\s*$/im.exec(out)?.[1];
  return { url, ...(code ? { code } : {}) };
}

/**
 * Starts ("provider"), polls ("loginId") or finishes ("loginId" + "code") an
 * OAuth login. The agent's own CLI does the exchange and stores the token; we
 * only relay the address and code it prints so the person can approve it.
 */
/** The last QR picture (block characters) in terminal output, as plain text. */
/**
 * Runs a command line under a pseudo-terminal where the OS has one, because login wizards only draw QR codes and
 * prompts on a terminal. Linux: util-linux `script -qec`; macOS: BSD `script -q /dev/null`; Windows has no such
 * wrapper, so the line runs through the shell as is (the wizards used here also work on plain pipes).
 */
export function inPty(line: string, platform: NodeJS.Platform = process.platform): { cmd: string; args: string[] } {
  if (platform === "win32") return { cmd: "cmd.exe", args: ["/d", "/s", "/c", line] };
  if (platform === "darwin") return { cmd: "script", args: ["-q", "/dev/null", "sh", "-c", line] };
  return { cmd: "script", args: ["-qec", line, "/dev/null"] };
}

/** End a login CLI and everything it started (a wizard runs a bridge under a pty wrapper), not just the wrapper. */
function stop(child: ChildProcess): void {
  try {
    if (process.platform !== "win32" && child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
}

export function lastQr(raw: string): string | undefined {
  const lines = clean(raw).split(/\r?\n/);
  let best: string[] = [];
  let cur: string[] = [];
  for (const ln of lines) {
    // a QR row is block characters mixed with spaces (the quiet zone and light modules), e.g. "█ ▄▄▄▄▄ █▀ █▀▀ ▄█"
    if (ln.length >= 20 && /^[\u2580-\u259f ]+$/.test(ln) && (ln.match(/[\u2580-\u259f]/g)?.length ?? 0) >= 8) cur.push(ln.replace(/\s+$/, ""));
    else if (cur.length > 0) {
      if (cur.length >= 10) best = cur;
      cur = [];
    }
  }
  if (cur.length >= 10) best = cur;
  return best.length > 0 ? best.join("\n") : undefined;
}

/**
 * Whether a QR wizard's output says the device is linked, or that pairing failed.
 * The latest phrase wins, so a repaired session that failed earlier can still succeed.
 */
export function qrOutcome(raw: string): { status: "done" | "failed"; message: string } | undefined {
  const text = clean(raw);
  const success = [...text.matchAll(/pairing complete|credentials saved|paired successfully|configured and paired|whatsapp connected/gi)].pop();
  const failure = [...text.matchAll(/pairing may not have completed|logged out\./gi)].pop();
  if (!success && !failure) return undefined;
  const successAt = success?.index ?? -1;
  const failureAt = failure?.index ?? -1;
  if (failure && failureAt > successAt) return { status: "failed", message: "Pemadanan tidak selesai. Kode QR ditutup. Coba hubungkan lagi." };
  return { status: "done", message: /whatsapp/i.test(text) ? "WhatsApp berhasil dipasangkan." : "Perangkat berhasil dipasangkan." };
}

export async function modelLogin(runtime: AgentRuntime, configFile: string | undefined, content: string, override?: (name: string) => LoginSpec | string): Promise<ConfigResult> {
  if (configFile === undefined) return { ok: false, message: "this machine has no settings directory for this agent" };
  const req = parseRequest(content);
  if (!req) return { ok: false, message: "invalid request" };
  const view = (id: string, l: Login): ConfigResult => ({ ok: true, message: l.status === "waiting" && !l.paired ? "waiting for approval" : l.message, content: JSON.stringify({ loginId: id, status: l.status, provider: l.provider, message: l.message, needsCode: l.needsCode, ...(l.hint ? { hint: l.hint } : {}), ...(l.status === "waiting" ? { url: l.url, code: l.code, ...(l.qr && !l.paired ? { screen: l.screen } : {}), ...(l.paired ? { paired: true } : {}) } : {}) }) });
  for (const [id, l] of logins) if (l.status !== "waiting" && Date.now() - l.at > 15 * 60_000) logins.delete(id);
  if (typeof req.loginId === "string") {
    const l = logins.get(req.loginId);
    if (!l) return { ok: false, message: "login not found or expired" };
    if (req.code !== undefined) {
      if (typeof req.code !== "string" || !loginReplyAccepted(req.code) || !l.needsCode || l.status !== "waiting") return { ok: false, message: "this login is not waiting for a code" };
      l.send(`${req.code}\n`);
      await new Promise((r) => setTimeout(r, 4000));
    }
    return view(req.loginId, l);
  }
  const provider = req.provider;
  const label = req.label === undefined || req.label === "" ? undefined : req.label;
  if (typeof provider !== "string" || !PROVIDER_RE.test(provider)) return { ok: false, message: "invalid provider id" };
  if (label !== undefined && (typeof label !== "string" || !LABEL_RE.test(label))) return { ok: false, message: "invalid label" };
  const picked = override ? override(provider) : loginSpec(runtime, provider, label as string | undefined, runtime === "openclaw" ? await openclawAgent(configFile) : "");
  if (typeof picked === "string") return { ok: false, message: picked };
  const spec = runtime === "hermes" ? { ...picked, args: [...hermesProfileFlag(configFile), ...picked.args] } : picked;
  if ([...logins.values()].filter((l) => l.status === "waiting").length >= 3) return { ok: false, message: "too many logins in progress" };

  const as = await asOwner(configFile);
  const child = spawn(spec.cmd, spec.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32", ...(as ? { uid: as.uid, gid: as.gid, env: { ...process.env, HOME: as.home } } : {}) });
  const id = randomBytes(8).toString("hex");
  let out = "";
  const l: Login = { provider, status: "waiting", message: "", needsCode: spec.needsCode, qr: spec.qr === true, at: Date.now(), kill: () => stop(child), send: (t) => child.stdin?.write(t) };
  logins.set(id, l);
  let seen: () => void = () => undefined;
  const found = new Promise<void>((r) => (seen = r));
  const onData = (b: Buffer): void => {
    out = (out + b.toString("utf8")).slice(-20_000);
    if (spec.qr) {
      const outcome = l.status === "waiting" ? qrOutcome(out) : undefined;
      if (outcome?.status === "failed") {
        l.status = "failed";
        l.message = outcome.message;
        l.at = Date.now();
        seen();
      } else if (outcome?.status === "done" && !l.paired) {
        // Hide the QR as soon as the wizard says the phone is linked. The process is left
        // running so it can still save the session; the close handler records the final status.
        l.paired = true;
        l.message = outcome.message;
        l.at = Date.now();
        seen();
      }
      const q = lastQr(out);
      if (q !== undefined && !l.paired) {
        const first = l.screen === undefined;
        l.screen = q;
        if (first) seen();
      }
    } else if (l.url === undefined) {
      const p = parseLoginOutput(out);
      if (p.url) {
        l.url = p.url;
        l.code = p.code;
        seen();
      }
    } else if (l.code === undefined) l.code = parseLoginOutput(out).code;
    const hint = loginHint(out);
    if (hint !== "wait") {
      l.hint = hint;
      if (hint === "callback" || hint === "code") l.needsCode = true;
      seen();
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.stdin.on("error", () => undefined);
  if (spec.stdin !== undefined) child.stdin.write(spec.stdin);
  const timer = setTimeout(() => stop(child), LOGIN_MAX_MS);
  child.on("error", (e) => {
    l.status = "failed";
    l.message = `cannot run ${spec.cmd}: ${e.message.slice(0, 60)}`;
    l.at = Date.now();
    clearTimeout(timer);
    seen();
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (spec.qr) {
      const outcome = qrOutcome(out);
      if (outcome?.status === "failed") {
        l.status = "failed";
        l.message = outcome.message;
      } else if (l.status === "waiting" && (outcome?.status === "done" || code === 0)) {
        l.status = "done";
        l.paired = true;
        l.message = outcome?.message ?? (provider === "whatsapp" ? "WhatsApp berhasil dipasangkan." : "Perangkat berhasil dipasangkan.");
      } else if (l.status === "waiting") {
        l.status = "failed";
        l.message = `login did not finish: ${tidy(out) || `exit ${String(code)}`}`;
      } else if (outcome?.status === "done") {
        l.status = "done";
        l.paired = true;
        l.message = outcome.message;
      }
    } else if (l.status === "waiting") {
      const ok = spec.confirm ? spec.confirm(out, code ?? 1) : code === 0;
      l.status = ok ? "done" : "failed";
      l.message = ok ? `login complete for ${provider}` : (spec.failMessage?.(out) ?? `login did not finish: ${tidy(out) || `exit ${String(code)}`}`);
    }
    l.at = Date.now();
    seen();
  });
  await Promise.race([found, new Promise<void>((r) => setTimeout(r, spec.patient === true ? 6_000 : 25_000))]);
  if (l.status === "waiting" && l.url === undefined && l.screen === undefined && spec.patient === true) {
    l.message = "preparing";
  } else if (l.status === "waiting" && l.url === undefined && l.screen === undefined) {
    l.kill();
    l.status = "failed";
    l.message = `no login address received: ${tidy(out) || "no output"}`;
  }
  return view(id, l);
}
