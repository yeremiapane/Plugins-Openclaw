import { execFile } from "node:child_process";
import { fastStartEnv } from "../inventory/cliEnv.js";
import { commandOnPath } from "../inventory/bin.js";
import type { HealthIssueReport } from "../hub-client/types.js";

/** Runs one program and returns what it printed. Never throws. */
export type RunCli = (cmd: string, args: string[], timeoutMs: number) => Promise<{ code: number; out: string }>;

export const defaultRun: RunCli = (cmd, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 << 20, windowsHide: true, env: fastStartEnv() }, (e, out) => {
      const code = e === null ? 0 : typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : 1;
      resolve({ code, out: String(out) });
    });
  });

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/**
 * One safe line for the admin. Phone numbers and e-mail addresses are masked
 * because CLI error text sometimes quotes the account that failed.
 */
export function safeText(s: string, max: number): string {
  const t = s
    .replace(ANSI, "")
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]+/g, " ")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "<number>")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const part = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "x";
const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** CLIs print plugin warnings before the JSON; take the object that follows. */
export function parseJsonOutput(out: string): unknown {
  const start = out.indexOf("{");
  if (start < 0) return undefined;
  for (const end of [out.length, out.lastIndexOf("}") + 1]) {
    try {
      return JSON.parse(out.slice(start, end)) as unknown;
    } catch {
      // try the trimmed slice
    }
  }
  return undefined;
}

function label(name: string, labels: Record<string, unknown> | undefined): string {
  return safeText(str(labels?.[name]) ?? name, 60);
}

/** Problems with chat channels, from `openclaw channels status --json`. */
export function channelIssues(json: unknown): HealthIssueReport[] | undefined {
  const root = obj(json);
  const channels = obj(root?.["channels"]);
  if (root === undefined || channels === undefined) return undefined;
  const labels = obj(root["channelLabels"]);
  const accounts = obj(root["channelAccounts"]);
  const out: HealthIssueReport[] = [];
  const covered = new Set<string>();

  for (const name of Object.keys(channels)) {
    const list = Array.isArray(accounts?.[name]) ? (accounts![name] as unknown[]).map(obj).filter((a): a is Record<string, unknown> => a !== undefined) : [];
    const rows = list.length > 0 ? list : [{ accountId: "default", ...obj(channels[name]) }];
    for (const a of rows) {
      const id = str(a["accountId"]) ?? "default";
      if (a["enabled"] === false || a["configured"] === false) continue;
      const down = a["running"] === false || a["connected"] === false;
      if (!down) continue;
      const unlinked = a["linked"] === false;
      const why = str(a["lastError"]);
      const nice = label(name, labels);
      const subject = id === "default" ? nice : `${nice} (${safeText(id, 40)})`;
      covered.add(`${name}/${id}`);
      out.push({
        key: `channel:${part(name)}:${part(id)}`,
        kind: "channel",
        severity: "error",
        subject,
        code: unlinked ? "not-linked" : "disconnected",
        message: unlinked
          ? `${subject} is not linked any more. Log in to it again.`
          : `${subject} is disconnected${why === undefined ? "." : `: ${safeText(why, 160)}`}`,
      });
    }
  }
  // Problems OpenClaw already worked out itself, for anything not covered above.
  if (Array.isArray(root["statusIssues"])) {
    for (const raw of root["statusIssues"]) {
      const i = obj(raw);
      const ch = str(i?.["channel"]);
      const msg = str(i?.["message"]);
      if (i === undefined || ch === undefined || msg === undefined) continue;
      const acct = str(i["accountId"]) ?? "default";
      if (covered.has(`${ch}/${acct}`)) continue;
      out.push({
        key: `channel:${part(ch)}:${part(acct)}:status`,
        kind: "channel",
        severity: "warn",
        subject: label(ch, labels),
        code: "status-issue",
        message: safeText(msg, 240),
      });
    }
  }
  if (obj(root["eventLoop"])?.["degraded"] === true) {
    out.push({ key: "service:event-loop", kind: "service", severity: "warn", subject: "OpenClaw gateway", code: "slow", message: "The OpenClaw gateway is overloaded and responding slowly." });
  }
  return out;
}

function remaining(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  if (h >= 48) return `${Math.floor(h / 24)} days`;
  if (h >= 1) return `${h} hours`;
  return `${Math.max(1, Math.floor(ms / 60_000))} minutes`;
}

/** Model logins that ran out, from `openclaw models status --json`. Account names and labels are never read. */
export function modelIssues(json: unknown): HealthIssueReport[] | undefined {
  const auth = obj(obj(json)?.["auth"]);
  if (auth === undefined) return undefined;
  const out: HealthIssueReport[] = [];
  const providers = obj(auth["oauth"])?.["providers"];
  if (Array.isArray(providers)) {
    for (const raw of providers) {
      const p = obj(raw);
      const name = str(p?.["provider"]);
      const status = str(p?.["status"]);
      if (p === undefined || name === undefined) continue;
      const shown = safeText(name, 40);
      if (status === "expired") {
        out.push({ key: `auth:${part(name)}`, kind: "auth", severity: "error", subject: `${shown} login`, code: "expired", message: `The ${shown} login has expired. Log in to ${shown} again.` });
      } else if (status === "expiring") {
        const ms = typeof p["remainingMs"] === "number" ? p["remainingMs"] : undefined;
        out.push({ key: `auth:${part(name)}`, kind: "auth", severity: "warn", subject: `${shown} login`, code: "expiring", message: `The ${shown} login runs out in ${ms === undefined ? "a short while" : remaining(ms)}.` });
      }
    }
  }
  if (Array.isArray(auth["missingProvidersInUse"])) {
    for (const raw of auth["missingProvidersInUse"]) {
      const name = str(raw);
      if (name === undefined) continue;
      const key = `auth:${part(name)}`;
      if (out.some((i) => i.key === key)) continue;
      const shown = safeText(name, 40);
      out.push({ key, kind: "auth", severity: "error", subject: `${shown} login`, code: "missing", message: `A model from ${shown} is in use but no login is set up for it.` });
    }
  }
  return out;
}

/** Hermes only exposes human text, so this checks one thing: is its gateway running. */
export function hermesIssues(text: string): HealthIssueReport[] | undefined {
  const line = text.replace(ANSI, "").split(/\r?\n/).find((l) => /^\s*Gateway:/i.test(l));
  if (line === undefined) return undefined;
  const down = /✗|✘|\bnot running\b|\bstopped\b|\bdown\b/i.test(line);
  const up = /✓|✔|\brunning\b/i.test(line);
  if (!down && !up) return undefined;
  return down ? [{ key: "service:hermes-gateway", kind: "service", severity: "error", subject: "Hermes gateway", code: "stopped", message: "The Hermes gateway is not running." }] : [];
}

interface Group {
  name: string;
  run: (run: RunCli) => Promise<HealthIssueReport[] | undefined>;
}

const GROUPS: Record<string, Group[]> = {
  openclaw: [
    { name: "channels", run: async (run) => { const r = await run("openclaw", ["--no-color", "channels", "status", "--json"], 45_000); return r.code === 0 ? channelIssues(parseJsonOutput(r.out)) : undefined; } },
    { name: "models", run: async (run) => { const r = await run("openclaw", ["--no-color", "models", "status", "--json"], 45_000); return r.code === 0 ? modelIssues(parseJsonOutput(r.out)) : undefined; } },
  ],
  hermes: [
    { name: "gateway", run: async (run) => { const r = await run("hermes", ["status"], 30_000); return r.code === 0 ? hermesIssues(r.out) : undefined; } },
  ],
};

export interface HealthCollectorDeps {
  runtime: string;
  env?: { PATH?: string | undefined; Path?: string | undefined; PATHEXT?: string | undefined };
  run?: RunCli;
  /** A problem is reported once it was seen on this many checks in a row, so a restart does not raise an alarm. Default 2. */
  confirmations?: number;
}

/**
 * Looks at the local agent system and returns what is wrong right now. A
 * check that cannot run keeps its last answer instead of reporting "all fine",
 * and when no check can run the result is undefined (nothing is sent).
 */
export class HealthCollector {
  readonly #d: HealthCollectorDeps;
  readonly #last = new Map<string, HealthIssueReport[]>();
  readonly #streak = new Map<string, number>();

  constructor(deps: HealthCollectorDeps) {
    this.#d = deps;
  }

  /** True when this runtime has any check at all. */
  get supported(): boolean {
    return GROUPS[this.#d.runtime] !== undefined;
  }

  async collect(): Promise<HealthIssueReport[] | undefined> {
    const groups = GROUPS[this.#d.runtime];
    if (groups === undefined || !commandOnPath(this.#d.runtime, this.#d.env ?? process.env)) return undefined;
    const run = this.#d.run ?? defaultRun;
    let any = false;
    const now: HealthIssueReport[] = [];
    for (const g of groups) {
      let got: HealthIssueReport[] | undefined;
      try {
        got = await g.run(run);
      } catch {
        got = undefined;
      }
      if (got !== undefined) {
        any = true;
        this.#last.set(g.name, got);
      }
      now.push(...(this.#last.get(g.name) ?? []));
    }
    if (!any) return undefined;
    const need = this.#d.confirmations ?? 2;
    const keys = new Set(now.map((i) => i.key));
    for (const k of [...this.#streak.keys()]) if (!keys.has(k)) this.#streak.delete(k);
    for (const k of keys) this.#streak.set(k, (this.#streak.get(k) ?? 0) + 1);
    return now.filter((i) => (this.#streak.get(i.key) ?? 0) >= need).slice(0, 50);
  }
}

export interface HealthReporterDeps {
  collector: { collect(): Promise<HealthIssueReport[] | undefined> };
  send(issues: HealthIssueReport[]): Promise<unknown>;
  log?: (line: string) => void;
  intervalMs?: number;
  firstDelayMs?: number;
  /** Resend an unchanged snapshot at least this often (it keeps "last seen" fresh). Default 10 minutes. */
  heartbeatMs?: number;
  now?: () => number;
}

/** Sends the health snapshot to the Hub when it changes, and now and then even when it has not. */
export class HealthReporter {
  #timer: ReturnType<typeof setInterval> | undefined;
  #first: ReturnType<typeof setTimeout> | undefined;
  #sentKey: string | undefined;
  #sentAt = 0;
  #busy = false;
  readonly #d: HealthReporterDeps;

  constructor(deps: HealthReporterDeps) {
    this.#d = deps;
  }

  async reportOnce(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      const issues = await this.#d.collector.collect();
      if (issues === undefined) return;
      const now = (this.#d.now ?? Date.now)();
      const sig = JSON.stringify(issues.map((i) => [i.key, i.severity, i.code, i.message]));
      if (sig === this.#sentKey && now - this.#sentAt < (this.#d.heartbeatMs ?? 10 * 60_000)) return;
      await this.#d.send(issues);
      this.#sentKey = sig;
      this.#sentAt = now;
    } catch (e) {
      this.#d.log?.(`health report skipped: ${e instanceof Error ? e.message : "error"}`);
    } finally {
      this.#busy = false;
    }
  }

  start(): void {
    const every = this.#d.intervalMs ?? 3 * 60_000;
    this.#first = setTimeout(() => void this.reportOnce(), this.#d.firstDelayMs ?? 20_000);
    this.#timer = setInterval(() => void this.reportOnce(), every);
    this.#first.unref?.();
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#first !== undefined) clearTimeout(this.#first);
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#first = undefined;
    this.#timer = undefined;
  }
}
