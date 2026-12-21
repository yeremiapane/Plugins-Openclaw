import { lstat, mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { inspectSource, installSkill, type InstallDeps } from "./install.js";
import { installModelCredential, modelLogin, secretKeyInfo } from "./secrets.js";
import { extAct, extGet } from "./extensions.js";
import { agentAdmin } from "./agents.js";
import { clearOpenclawCatalog, listAgentModels, readAgentConfig, readRawConfig, writeAgentConfig, writeRawConfig } from "./agentconfig.js";
import type { AgentRuntime, ClaimedSkillCommands, SkillCommand } from "../hub-client/types.js";

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_CONTENT = 16 * 1024;
/** Used until the Hub says otherwise (older Hubs never do). */
const DEFAULT_MAX_READ = 16 * 1024;
const POLL_MS = 15_000;

export interface ApplyResult {
  ok: boolean;
  message: string;
  /** The SKILL.md body, for a "get". */
  content?: string;
}

function validContent(name: string, content: string): boolean {
  if (content.length === 0 || Buffer.byteLength(content) > MAX_CONTENT || !content.startsWith("---\n")) return false;
  const end = content.indexOf("\n---", 4);
  if (end < 0 || !content.slice(4, end).includes(`name: ${name}`)) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(content);
}

async function exists(p: string): Promise<"dir" | "symlink" | "file" | undefined> {
  try {
    const st = await lstat(p);
    return st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : "file";
  } catch {
    return undefined;
  }
}

/** Find an installed skill: `<root>/<name>`, or one category level down (Hermes). */
async function locate(root: string, name: string): Promise<string | undefined> {
  if ((await exists(join(root, name))) !== undefined) return join(root, name);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    if ((await exists(join(root, e.name, name))) === "dir") return join(root, e.name, name);
  }
  return undefined;
}

/**
 * Apply one command inside `root` (a skills directory). The skill name can
 * only be a plain slug, nothing outside `root` is touched, and symlinked
 * skills (shared with other tools) are never written through.
 */
export async function applySkillCommand(cmd: SkillCommand, root: string, maxRead: number = DEFAULT_MAX_READ, installDeps: InstallDeps = {}): Promise<ApplyResult> {
  const name = cmd.skill;
  if (!NAME_RE.test(name)) return { ok: false, message: "invalid skill name" };
  const absRoot = resolve(root);
  if ((await exists(dirname(absRoot))) !== "dir") return { ok: false, message: "skills location is missing on this machine" };
  if (cmd.op === "put") {
    if (cmd.content === undefined || !validContent(name, cmd.content)) return { ok: false, message: "invalid skill content" };
    await mkdir(absRoot, { recursive: false }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
    });
    const existing = await locate(absRoot, name);
    const dir = existing ?? join(absRoot, name);
    if (!resolve(dir).startsWith(absRoot + sep)) return { ok: false, message: "path escapes the skills directory" };
    const kind = await exists(dir);
    if (kind === "symlink") return { ok: false, message: "skill is a symlink managed elsewhere; edit it at its source" };
    if (kind === "file") return { ok: false, message: "a file with that name exists" };
    if (kind === undefined) await mkdir(dir);
    else if ((await exists(join(dir, "SKILL.md"))) !== "file") return { ok: false, message: "directory exists but is not a skill" };
    const tmp = join(dir, `.SKILL.md.${randomBytes(6).toString("hex")}.tmp`);
    await writeFile(tmp, cmd.content, { flag: "wx", mode: 0o644 });
    await rename(tmp, join(dir, "SKILL.md"));
    return { ok: true, message: kind === undefined ? "created" : "updated" };
  }
  if (cmd.op === "inspect") {
    if (cmd.content === undefined || cmd.content === "") return { ok: false, message: "no source given" };
    const r = await inspectSource(cmd.content, maxRead, installDeps);
    return r.content === undefined ? { ok: r.ok, message: r.message } : { ok: r.ok, message: r.message, content: r.content };
  }
  if (cmd.op === "install") {
    if (cmd.content === undefined || cmd.content === "") return { ok: false, message: "no source given" };
    return installSkill(cmd.content, name, absRoot, installDeps);
  }
  if (cmd.op === "get") {
    // Read-only: a symlinked skill may be read, since nothing is written.
    const dir = await locate(absRoot, name);
    if (dir === undefined) return { ok: false, message: "skill not found" };
    const file = join(dir, "SKILL.md");
    const st = await stat(file).catch(() => undefined);
    if (st === undefined || !st.isFile()) return { ok: false, message: "not a skill directory" };
    if (st.size > maxRead) return { ok: false, message: `skill is larger than ${Math.round(maxRead / 1024)} KiB (raise the read limit in the admin panel, or open it on the machine)` };
    return { ok: true, message: "read", content: await readFile(file, "utf8") };
  }
  if (cmd.op === "delete") {
    const dir = await locate(absRoot, name);
    if (dir === undefined) return { ok: false, message: "skill not found" };
    if (!resolve(dir).startsWith(absRoot + sep)) return { ok: false, message: "path escapes the skills directory" };
    const kind = await exists(dir);
    if (kind === "symlink") {
      await unlink(dir); // removes the link only, never the shared target
      return { ok: true, message: "link removed" };
    }
    if (kind !== "dir" || (await exists(join(dir, "SKILL.md"))) !== "file") return { ok: false, message: "not a skill directory" };
    await rm(dir, { recursive: true, force: false });
    return { ok: true, message: "deleted" };
  }
  return { ok: false, message: "unknown operation" };
}

/** SUPERLINK_SKILL_WRITE: "1" allows writes, anything else refuses them on this machine. */
export function writeOverride(env: Record<string, string | undefined>): { readOnly?: boolean } {
  return env["SUPERLINK_SKILL_WRITE"] === "1" ? { readOnly: false } : { readOnly: true };
}

export interface SkillTarget {
  runtime: AgentRuntime;
  /** The skills directory for this agent on this machine, or undefined when it is not managed here. */
  rootFor(agentId: string): string | undefined;
  /**
   * true: only reads are answered. false: writes are allowed here. The machine must set this;
   * an unset value is treated as read-only.
   */
  readOnly?: boolean;
  /** The agent's own settings file on this machine, for the settings commands. */
  configFile?: string;
  /** Settings file for one agent. When it returns a path, that file is used instead of `configFile`. */
  configFor?(agentId: string): string | undefined;
  /** This machine's gateway may add, rename and delete its own agents. Only the local gateway sets it; peers never do. */
  agentAdmin?: boolean;
  /** Runs after a put, delete or install succeeded, before the result is delivered, so the Hub lists the change by then. */
  afterWrite?(): Promise<void>;
}

export interface SkillCommandIO {
  claim(runtime: AgentRuntime): Promise<ClaimedSkillCommands>;
  finish(id: string, ok: boolean, message: string, content?: string): Promise<void>;
  /** Downloads an uploaded skill package from the Hub (the body is a gzip); absent when this machine cannot. */
  fetchPackage?(id: string): Promise<Response>;
}

// Catalog and source scans shell out or download. A settings read that shares
// the claim must be finished first, or the dashboard sits behind that work.
function commandRank(op: string): number {
  if (op === "config-models" || op === "ext-get" || op === "inspect" || op === "install") return 2;
  return 0;
}

/** Commands that only read: safe to run at the same time as each other. */
const PARALLEL_OPS = new Set(["config-get", "config-models", "config-raw-get", "secret-key", "ext-get"]);
const PARALLEL_READS = 4;
/** Changes never overlap, even when a second poll starts while the first is still working. */
let writeTail: Promise<unknown> = Promise.resolve();
function writeLock(fn: () => Promise<void>): Promise<void> {
  const run = writeTail.then(fn, fn);
  writeTail = run.catch(() => undefined);
  return run;
}

/** Claim and apply everything pending for the given targets. Never throws. */
export async function runSkillCommands(io: SkillCommandIO, targets: readonly SkillTarget[], log?: (l: string) => void, onLimits?: (l: { pollSeconds?: number; autostart?: boolean }) => void): Promise<number> {
  let n = 0;
  for (const t of targets) {
    let cmds: ClaimedSkillCommands;
    try {
      cmds = await io.claim(t.runtime);
    } catch (e) {
      log?.(`skill poll skipped: ${e instanceof Error ? e.message : "error"}`);
      continue;
    }
    onLimits?.({ ...(cmds.pollSeconds === undefined ? {} : { pollSeconds: cmds.pollSeconds }), ...(cmds.autostart === undefined ? {} : { autostart: cmds.autostart }) });
    const ordered = cmds.map((c, i) => ({ c, i })).sort((a, b) => commandRank(a.c.op) - commandRank(b.c.op) || a.i - b.i).map((x) => x.c);
    const handle = async (c: (typeof ordered)[number]): Promise<void> => {
      let r: ApplyResult;
      if (c.runtime && c.runtime !== t.runtime) {
        r = { ok: false, message: "command is for a different runtime" };
      } else {
        const root = t.rootFor(c.agentId);
        if (root === undefined) r = { ok: false, message: "agent is not managed on this machine" };
        else if (c.op !== "get" && c.op !== "config-get" && c.op !== "config-models" && c.op !== "config-raw-get" && c.op !== "secret-key" && c.op !== "ext-get" && (t.readOnly === true || (t.readOnly === undefined && cmds.writeEnabled !== true))) {
          r = {
            ok: false,
            message: t.readOnly === true ? "writes are off on this machine (read-only)" : "skill changes are turned off in the admin settings",
          };
        } else {
          try {
            // Agent add/remove talks to the install, not to one profile's settings file.
            const installFile = t.configFile;
            const file = c.op === "agent-add" || c.op === "agent-update" || c.op === "agent-delete" ? installFile : (t.configFor?.(c.agentId) ?? installFile);
            if (c.op === "config-get") r = await readAgentConfig(t.runtime, file, c.agentId);
            else if (c.op === "config-models") r = await listAgentModels(t.runtime, file, c.content ? (JSON.parse(c.content) as { provider?: string }).provider : undefined);
            else if (c.op === "secret-key") r = await secretKeyInfo(file);
            else if (c.op === "agent-add" || c.op === "agent-update" || c.op === "agent-delete") r = t.agentAdmin === true ? await agentAdmin(c.op, c.agentId, installFile, c.content ?? "", t.runtime) : { ok: false, message: "this machine has profile and agent changes turned off (SUPERLINK_AGENT_ADMIN is not 1)" };
            else if (c.op === "ext-get") r = await extGet(t.runtime, file, c.content ?? "");
            else if (c.op === "ext-act") r = await extAct(t.runtime, file, c.content ?? "");
            else if (c.op === "model-login") r = await modelLogin(t.runtime, file, c.content ?? "");
            else if (c.op === "model-install") r = await installModelCredential(t.runtime, file, c.content ?? "");
            else if (c.op === "config-raw-get") r = await readRawConfig(t.runtime, file);
            else if (c.op === "config-raw-put") r = await writeRawConfig(t.runtime, file, c.content ?? "");
            else if (c.op === "config-put") r = await writeAgentConfig(t.runtime, file, c.content ?? "", c.agentId);
            else r = await applySkillCommand(c, root, cmds.maxReadBytes, io.fetchPackage === undefined ? {} : { fetchPackage: (id) => io.fetchPackage!(id) });
          } catch (e) {
            r = { ok: false, message: e instanceof Error ? e.message.slice(0, 120) : "error" };
          }
        }
      }
      if (r.ok && (c.op === "model-install" || c.op === "config-put" || c.op === "config-raw-put" || c.op === "model-login")) clearOpenclawCatalog();
      log?.(`skill ${c.op} ${c.skill} (${c.agentId}): ${r.ok ? "ok" : "failed"} - ${r.message}`);
      if (r.ok && (c.op === "put" || c.op === "delete" || c.op === "install" || c.op === "agent-add" || c.op === "agent-update" || c.op === "agent-delete" || c.op === "ext-act") && t.afterWrite) {
        try {
          await t.afterWrite();
        } catch (e) {
          log?.(`inventory refresh failed: ${e instanceof Error ? e.message : "error"}`);
        }
      }
      try {
        await io.finish(c.id, r.ok, r.message, r.content);
      } catch (e) {
        log?.(`skill result not delivered: ${e instanceof Error ? e.message : "error"}`);
      }
      n++;
    };
    // Reads are independent CLI calls that each take seconds: run them side by side. Changes keep their order, one at a time.
    const reads = ordered.filter((c) => PARALLEL_OPS.has(c.op));
    const rest = ordered.filter((c) => !PARALLEL_OPS.has(c.op));
    const lanes: Promise<void>[] = [];
    let next = 0;
    for (let w = 0; w < Math.min(PARALLEL_READS, reads.length); w++) lanes.push((async () => { while (next < reads.length) await handle(reads[next++]!); })());
    lanes.push(writeLock(async () => { for (const c of rest) await handle(c); }));
    await Promise.all(lanes);
  }
  return n;
}

export interface SkillPoller {
  stop(): void;
  /** Poll now (a wake-up from the Hub). Coalesces: a poll already running is followed by exactly one more. */
  poke(): void;
}

/** Poll loop with an on-demand poke. */
export function startSkillPoller(io: SkillCommandIO, targets: () => readonly SkillTarget[], log?: (l: string) => void, intervalMs = POLL_MS, onAutostart?: (want: boolean) => void): SkillPoller {
  let busy = false;
  let again = false;
  let timer: ReturnType<typeof setInterval>;
  let every = intervalMs;
  const arm = (): void => {
    timer = setInterval(tick, every);
    timer.unref?.();
  };
  // The Hub's admin settings choose the fallback poll; clamp so a bad value cannot spin or stall.
  const onLimits = (l: { pollSeconds?: number; autostart?: boolean }): void => {
    if (l.autostart !== undefined) onAutostart?.(l.autostart);
    // No value from the Hub (the owner route never sends one): back to the built-in interval.
    const ms = l.pollSeconds === undefined ? intervalMs : Math.min(600_000, Math.max(5_000, l.pollSeconds * 1000));
    if (ms === every) return;
    every = ms;
    clearInterval(timer);
    arm();
  };
  const tick = (): void => {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    void runSkillCommands(io, targets(), log, onLimits).finally(() => {
      busy = false;
      if (again) {
        again = false;
        tick();
      }
    });
  };
  arm();
  tick();
  return { stop: () => clearInterval(timer), poke: tick };
}


/**
 * Hold the Hub's server-sent wake stream open and call `onWake` for each
 * `wake` event, so an executor with no WebSocket answers at once instead of on
 * its next poll. The Hub ends the stream every couple of minutes; this
 * reconnects with backoff. The poll stays on as the fallback.
 */
export function watchSkillWake(
  open: (signal: AbortSignal) => Promise<Response>,
  onWake: () => void,
  log?: (l: string) => void,
  retryMs = 2_000,
): () => void {
  const ctl = new AbortController();
  let delay = retryMs;
  const run = async (): Promise<void> => {
    while (!ctl.signal.aborted) {
      try {
        const res = await open(ctl.signal);
        if (!res.ok || !res.body) throw new Error(`wake stream ${res.status}`);
        delay = retryMs;
        const dec = new TextDecoder();
        let buf = "";
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (/^event: wake$/m.test(frame)) onWake();
          }
        }
        // Clean end (the Hub's own time limit): reconnect after a short pause so a stream that ends at once cannot spin.
        await new Promise((r) => setTimeout(r, retryMs).unref?.());
      } catch (err) {
        if (ctl.signal.aborted) return;
        log?.(`wake stream: ${err instanceof Error ? err.message : "error"}; retrying in ${Math.round(delay / 1000)}s`);
        await new Promise((r) => setTimeout(r, delay).unref?.());
        delay = Math.min(delay * 2, 60_000);
      }
    }
  };
  void run();
  return () => ctl.abort();
}
