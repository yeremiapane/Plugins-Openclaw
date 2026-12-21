import type { ReportedAgent } from "../hub-client/types.js";
import type { BackgroundService } from "../sdk/adapter.js";
import { scanSkillsDir, type FsLike, nodeFs } from "../inventory/skills.js";
import { join } from "node:path";
import { readFileSync } from "node:fs";

const OWNER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const REPORT_INTERVAL_MS = 10 * 60_000;

/**
 * Read agent ids/names from the host config. The shape differs between host
 * versions (`agents.list` array vs `agents.entries` map), so accept both and
 * drop anything the Hub would reject, so one odd entry cannot hide the rest.
 */
export function agentsFromConfig(config: unknown): ReportedAgent[] {
  return agentEntriesFromConfig(config).map(({ id, name, model }) => ({ id, name, ...(model === undefined ? {} : { model }) }));
}

interface AgentEntry {
  id: string;
  name: string;
  workspace?: string;
  model?: string;
}

/** A model setting is either a string or `{ primary }`. Anything else is not a model name. */
export function modelName(value: unknown): string | undefined {
  const raw = typeof value === "string" ? value : (value as { primary?: unknown } | null | undefined)?.primary;
  if (typeof raw !== "string") return undefined;
  const name = raw.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/.test(name) ? name : undefined;
}

export function agentEntriesFromConfig(config: unknown): AgentEntry[] {
  const agents = (config as { agents?: unknown } | null | undefined)?.agents;
  if (typeof agents !== "object" || agents === null) return [];
  const { list, entries, defaults } = agents as { list?: unknown; entries?: unknown; defaults?: unknown };
  const fallbackModel = modelName((defaults as { model?: unknown } | null | undefined)?.model);
  const found: Array<{ id: unknown; name: unknown; workspace?: unknown; model?: unknown }> = [];
  if (Array.isArray(list)) {
    for (const a of list) {
      if (typeof a === "object" && a !== null) {
        const r = a as { id?: unknown; name?: unknown; workspace?: unknown; model?: unknown };
        found.push({ id: r.id, name: r.name, workspace: r.workspace, model: r.model });
      }
    }
  }
  if (typeof entries === "object" && entries !== null && !Array.isArray(entries)) {
    for (const [id, v] of Object.entries(entries)) {
      const r = typeof v === "object" && v !== null ? (v as { name?: unknown; workspace?: unknown; model?: unknown }) : {};
      found.push({ id, name: r.name, workspace: r.workspace, model: r.model });
    }
  }
  const out = new Map<string, AgentEntry>();
  for (const f of found) {
    if (typeof f.id !== "string") continue;
    const id = f.id.trim().toLowerCase();
    if (!OWNER_ID_RE.test(id) || out.has(id)) continue;
    const name = typeof f.name === "string" ? f.name.trim().slice(0, 80) : "";
    const workspace = typeof f.workspace === "string" && f.workspace !== "" ? f.workspace : undefined;
    const model = modelName(f.model) ?? fallbackModel;
    out.set(id, { id, name, ...(workspace === undefined ? {} : { workspace }), ...(model === undefined ? {} : { model }) });
  }
  return [...out.values()].slice(0, 50);
}

/** Skills the host enables for every agent (`skills.entries.<name>.enabled: true`). Names only. */
export function enabledSkillNames(config: unknown): string[] {
  const entries = (config as { skills?: { entries?: unknown } } | null | undefined)?.skills?.entries;
  if (typeof entries !== "object" || entries === null) return [];
  return Object.entries(entries)
    .filter(([, v]) => typeof v === "object" && v !== null && (v as { enabled?: unknown }).enabled === true)
    .map(([k]) => k.slice(0, 80))
    .slice(0, 60);
}

/** Where a skill command for this OpenClaw agent is stored. A workspace wins; otherwise the shared dir. */
export function workspaceSkillsDir(config: unknown, agentId: string, shared: string): string {
  const e = agentEntriesFromConfig(config).find((a) => a.id === agentId);
  return e?.workspace === undefined ? shared : join(e.workspace, "skills");
}

/** Agents from the host config, each with its workspace skills and the globally enabled ones. */
export async function collectOwnerAgents(config: unknown, fs: FsLike = nodeFs): Promise<ReportedAgent[]> {
  const global = enabledSkillNames(config);
  const out: ReportedAgent[] = [];
  for (const e of agentEntriesFromConfig(config)) {
    const skills = e.workspace === undefined ? [] : await scanSkillsDir(join(e.workspace, "skills"), fs);
    const known = new Set(skills.map((s) => s.name));
    for (const g of global) if (!known.has(g)) skills.push({ name: g });
    out.push({ id: e.id, name: e.name, ...(e.model === undefined ? {} : { model: e.model }), ...(skills.length > 0 ? { skills: skills.slice(0, 100) } : {}) });
  }
  return out;
}

/** The settings file as it is now (agents can be added or removed while the gateway runs); the start-up snapshot if it cannot be read. */
export function freshConfig(file: string | undefined, snapshot: unknown): unknown {
  if (file === undefined) return snapshot;
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
  } catch {
    return snapshot;
  }
}

export interface OwnerAgentReporterDeps {
  /** openclaw.json: re-read on every report so agents added or deleted since start-up show up. */
  configFile?: string;
  hub: { reportOwnerAgents(agents: readonly ReportedAgent[], runtime?: "openclaw"): Promise<unknown> };
  fs?: FsLike;
  log?: (line: string) => void;
  intervalMs?: number;
}

/** Background service: publishes this owner's agent list to the Hub, then refreshes it. */
export class OwnerAgentReporter implements BackgroundService {
  readonly name = "superlink-owner-agents";
  #timer: ReturnType<typeof setInterval> | undefined;
  #config: unknown;
  readonly #d: OwnerAgentReporterDeps;

  constructor(deps: OwnerAgentReporterDeps) {
    this.#d = deps;
  }

  async reportOnce(): Promise<void> {
    try {
      const agents = await collectOwnerAgents(freshConfig(this.#d.configFile, this.#config), this.#d.fs);
      if (agents.length === 0) return;
      await this.#d.hub.reportOwnerAgents(agents, "openclaw");
    } catch (err) {
      this.#d.log?.(`agent report skipped: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }

  async start(): Promise<void> {
    await this.startWithContext(undefined);
  }

  async startWithContext(ctx: unknown): Promise<void> {
    this.#config = (ctx as { config?: unknown } | undefined)?.config;
    void this.reportOnce();
    this.#timer = setInterval(() => void this.reportOnce(), this.#d.intervalMs ?? REPORT_INTERVAL_MS);
    this.#timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
