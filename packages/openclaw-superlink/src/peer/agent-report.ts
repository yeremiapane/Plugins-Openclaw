import type { KeyObject } from "node:crypto";
import { commandOnPath, runtimeProgram } from "../inventory/bin.js";
import { scanSkillsDir } from "../inventory/skills.js";
import type { AgentRuntime, ReportedAgent, ReportedSkill } from "../hub-client/types.js";

const CARD_PATH = "/.well-known/agent-card.json";
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const REPORT_INTERVAL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 8_000;

/** Turn an A2A agent card into the (single) agent that card describes. */
export function agentsFromCard(card: unknown): ReportedAgent[] {
  if (typeof card !== "object" || card === null) return [];
  const raw = (card as { name?: unknown }).name;
  if (typeof raw !== "string" || raw.trim() === "") return [];
  const name = raw.trim().slice(0, 80);
  // Keep the id id-safe; the human name stays readable.
  const id = name.replace(/[^A-Za-z0-9._:-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 80);
  if (!ID_RE.test(id)) return [];
  const desc = (card as { description?: unknown }).description;
  const description = typeof desc === "string" ? desc.trim().slice(0, 240) : "";
  const skills = skillsFromCard(card);
  return [{ id, name, ...(description === "" ? {} : { description }), ...(skills.length > 0 ? { skills } : {}) }];
}

/** A2A cards list what the agent can do under `skills`; keep name and a short description only. */
export function skillsFromCard(card: unknown): ReportedSkill[] {
  const raw = (card as { skills?: unknown }).skills;
  if (!Array.isArray(raw)) return [];
  const out: ReportedSkill[] = [];
  for (const s of raw) {
    if (typeof s !== "object" || s === null) continue;
    const r = s as { name?: unknown; id?: unknown; description?: unknown };
    const n = typeof r.name === "string" && r.name.trim() !== "" ? r.name : typeof r.id === "string" ? r.id : "";
    if (n.trim() === "") continue;
    const d = typeof r.description === "string" ? r.description.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    out.push(d === "" ? { name: n.trim().slice(0, 80) } : { name: n.trim().slice(0, 80), description: d });
    if (out.length >= 100) break;
  }
  return out;
}

export interface PeerAgentReporterDeps {
  a2aBaseUrl: string;
  bearer: string;
  peerId: string;
  privateKey: KeyObject;
  hub: {
    reportPeerAgents(p: { peerId: string; privateKey: KeyObject; agents: readonly ReportedAgent[]; runtime?: AgentRuntime }): Promise<unknown>;
  };
  runtime?: AgentRuntime;
  /** PATH used to decide whether `runtime`'s program is installed. Defaults to process.env. */
  env?: { PATH?: string | undefined; Path?: string | undefined; PATHEXT?: string | undefined };
  /** Extra agents from this machine (e.g. Claude Code / Codex inventory), sent in the same report. */
  /** Directory of `<skill>/SKILL.md` (optionally one category level deep) to list on the card agent. */
  skillsDir?: string;
  extraAgents?: () => Promise<ReportedAgent[]>;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  intervalMs?: number;
}

/**
 * Reads the local A2A agent card and tells the Hub which agent this peer
 * exposes, so the dashboard can show it. Best-effort: failures are logged and
 * never affect message handling (an older Hub simply has no such route).
 */
export class PeerAgentReporter {
  #timer: ReturnType<typeof setInterval> | undefined;
  #notedMissing = false;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #retryMs = 0;
  readonly #d: PeerAgentReporterDeps;

  constructor(deps: PeerAgentReporterDeps) {
    this.#d = deps;
  }

  /** Reports once; true when the Hub took the report. */
  async reportOnce(): Promise<boolean> {
    const f = this.#d.fetch ?? fetch;
    const env = this.#d.env ?? process.env;
    const program = this.#d.runtime === undefined ? undefined : runtimeProgram(this.#d.runtime);
    const present = program === undefined || commandOnPath(program, env);
    try {
      let agents: ReportedAgent[] = [];
      if (!present) {
        // An A2A card is not an agent when the runtime's own program is absent.
        // Report an empty list so a previously shown agent is removed.
        if (!this.#notedMissing) {
          this.#notedMissing = true;
          this.#d.log?.(`${this.#d.runtime} is not installed; no agent reported`);
        }
      } else {
        this.#notedMissing = false;
        try {
          const res = await f(this.#d.a2aBaseUrl.replace(/\/+$/, "") + CARD_PATH, {
            headers: { Authorization: `Bearer ${this.#d.bearer}`, Accept: "application/json" },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          });
          if (!res.ok) throw new Error(`agent card HTTP ${res.status}`);
          agents = agentsFromCard(await res.json());
          if (agents.length === 0) throw new Error("agent card has no usable name");
        } catch (e) {
          // A host peer with only Claude/Codex has no A2A agent; its inventory is still worth reporting.
          if (this.#d.extraAgents === undefined) throw e;
        }
      }
      if (this.#d.skillsDir !== undefined && agents[0] !== undefined) {
        const found = await scanSkillsDir(this.#d.skillsDir);
        if (found.length > 0) agents[0].skills = found;
      }
      if (this.#d.extraAgents !== undefined) {
        try {
          const have = new Set(agents.map((a) => a.id));
          for (const x of await this.#d.extraAgents()) if (!have.has(x.id) && agents.length < 50) agents.push(x);
        } catch (e) {
          this.#d.log?.(`host inventory skipped: ${e instanceof Error ? e.message : "error"}`);
        }
      }
      await this.#d.hub.reportPeerAgents({
        peerId: this.#d.peerId,
        privateKey: this.#d.privateKey,
        agents,
        ...(this.#d.runtime === undefined ? {} : { runtime: this.#d.runtime }),
      });
      return true;
    } catch (err) {
      this.#d.log?.(`agent report skipped: ${err instanceof Error ? err.message : "unknown error"}`);
      return false;
    }
  }

  /**
   * The first report is made while the peer is still being paired (the owner may not have approved yet), so the Hub
   * can refuse it. Without a quick retry the agent would only appear at the next regular report, ten minutes later.
   */
  async #cycle(): Promise<void> {
    if (await this.reportOnce()) {
      this.#retryMs = 0;
      return;
    }
    this.#retryMs = Math.min(this.#retryMs === 0 ? 10_000 : this.#retryMs * 2, 120_000);
    if (this.#retry !== undefined) clearTimeout(this.#retry);
    this.#retry = setTimeout(() => void this.#cycle(), this.#retryMs);
    this.#retry.unref?.();
  }

  start(): void {
    void this.#cycle();
    this.#timer = setInterval(() => void this.#cycle(), this.#d.intervalMs ?? REPORT_INTERVAL_MS);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    if (this.#retry !== undefined) clearTimeout(this.#retry);
    this.#retry = undefined;
  }
}
