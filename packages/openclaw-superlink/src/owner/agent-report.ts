import type { ReportedAgent } from "../hub-client/types.js";
import type { BackgroundService } from "../sdk/adapter.js";

const OWNER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const REPORT_INTERVAL_MS = 10 * 60_000;

/**
 * Read agent ids/names from the host config. The shape differs between host
 * versions (`agents.list` array vs `agents.entries` map), so accept both and
 * drop anything the Hub would reject, so one odd entry cannot hide the rest.
 */
export function agentsFromConfig(config: unknown): ReportedAgent[] {
  const agents = (config as { agents?: unknown } | null | undefined)?.agents;
  if (typeof agents !== "object" || agents === null) return [];
  const { list, entries } = agents as { list?: unknown; entries?: unknown };
  const found: Array<{ id: unknown; name: unknown }> = [];
  if (Array.isArray(list)) {
    for (const a of list) {
      if (typeof a === "object" && a !== null) found.push({ id: (a as { id?: unknown }).id, name: (a as { name?: unknown }).name });
    }
  }
  if (typeof entries === "object" && entries !== null && !Array.isArray(entries)) {
    for (const [id, v] of Object.entries(entries)) {
      found.push({ id, name: typeof v === "object" && v !== null ? (v as { name?: unknown }).name : undefined });
    }
  }
  const out = new Map<string, ReportedAgent>();
  for (const f of found) {
    if (typeof f.id !== "string") continue;
    const id = f.id.trim().toLowerCase();
    if (!OWNER_ID_RE.test(id) || out.has(id)) continue;
    const name = typeof f.name === "string" ? f.name.trim().slice(0, 80) : "";
    out.set(id, { id, name });
  }
  return [...out.values()].slice(0, 50);
}

export interface OwnerAgentReporterDeps {
  hub: { reportOwnerAgents(agents: readonly ReportedAgent[]): Promise<unknown> };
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
      const agents = agentsFromConfig(this.#config);
      if (agents.length === 0) return;
      await this.#d.hub.reportOwnerAgents(agents);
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
