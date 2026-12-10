import type { KeyObject } from "node:crypto";
import type { ReportedAgent } from "../hub-client/types.js";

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
  return [description === "" ? { id, name } : { id, name, description }];
}

export interface PeerAgentReporterDeps {
  a2aBaseUrl: string;
  bearer: string;
  peerId: string;
  privateKey: KeyObject;
  hub: {
    reportPeerAgents(p: { peerId: string; privateKey: KeyObject; agents: readonly ReportedAgent[] }): Promise<unknown>;
  };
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
  readonly #d: PeerAgentReporterDeps;

  constructor(deps: PeerAgentReporterDeps) {
    this.#d = deps;
  }

  async reportOnce(): Promise<void> {
    const f = this.#d.fetch ?? fetch;
    try {
      const res = await f(this.#d.a2aBaseUrl.replace(/\/+$/, "") + CARD_PATH, {
        headers: { Authorization: `Bearer ${this.#d.bearer}`, Accept: "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`agent card HTTP ${res.status}`);
      const agents = agentsFromCard(await res.json());
      if (agents.length === 0) throw new Error("agent card has no usable name");
      await this.#d.hub.reportPeerAgents({ peerId: this.#d.peerId, privateKey: this.#d.privateKey, agents });
    } catch (err) {
      this.#d.log?.(`agent report skipped: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }

  start(): void {
    void this.reportOnce();
    this.#timer = setInterval(() => void this.reportOnce(), this.#d.intervalMs ?? REPORT_INTERVAL_MS);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
