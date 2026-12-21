// Chooses which local agent answers a question that names one (peer links).
//
// The Hub names the agent the admin allowed; this peer must answer with that
// agent or refuse. Answering with the default agent instead would hand the
// question to an agent the admin did not choose, so every unknown name fails.

import { agentsFromCard } from "./agent-report.js";
import type { FetchLike } from "./a2a-adapter.js";

const CARD_PATH = "/.well-known/agent-card.json";
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const TTL_MS = 60_000;
const TIMEOUT_MS = 8_000;

export type AgentRouter = (agent: string) => Promise<string | null>;

export interface AgentRouterOptions {
  runtime: string | undefined;
  /** Origin of the local A2A endpoint, with no trailing slash. */
  baseUrl: string;
  bearer: () => string | Promise<string>;
  fetch: FetchLike;
  now?: () => number;
}

/** The agent answers "default" calls: the runtime's own default agent and its card name. */
const DEFAULT_ALIASES: Record<string, readonly string[]> = {
  openclaw: ["default", "main"],
};

/**
 * Returns the A2A origin to send to for `agent`, or null when this peer cannot
 * reach that agent. The default agent keeps the base URL. A Hermes profile
 * served by the gateway answers under `<base>/<profile>`; the path counts only
 * when that agent's own card says so, because Hermes answers an unknown path
 * with the default agent.
 */
export function createAgentRouter(opts: AgentRouterOptions): AgentRouter {
  const now = opts.now ?? Date.now;
  const base = opts.baseUrl.replace(/\/+$/, "");
  let defaultId: { id: string; at: number } | undefined;
  const served = new Map<string, { url: string | null; at: number }>();

  const cardOf = async (url: string): Promise<unknown> => {
    try {
      const res = await opts.fetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${await opts.bearer()}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return res.ok ? (JSON.parse(await res.text()) as unknown) : undefined;
    } catch {
      return undefined;
    }
  };

  const cardName = async (): Promise<string> => {
    if (defaultId !== undefined && now() - defaultId.at < TTL_MS) return defaultId.id;
    const id = agentsFromCard(await cardOf(base + CARD_PATH))[0]?.id ?? "";
    defaultId = { id, at: now() };
    return id;
  };

  return async (agent) => {
    if (!AGENT_ID.test(agent)) return null;
    const aliases = DEFAULT_ALIASES[opts.runtime ?? ""] ?? ["default"];
    if (aliases.includes(agent) || (await cardName()) === agent) return base;
    if (opts.runtime !== "hermes") return null;

    const hit = served.get(agent);
    if (hit !== undefined && now() - hit.at < TTL_MS) return hit.url;
    const url = `${base}/${encodeURIComponent(agent)}`;
    const card = await cardOf(url + CARD_PATH);
    let path = "";
    try {
      const claimed = (card as { url?: unknown } | undefined)?.url;
      if (typeof claimed === "string") path = new URL(claimed).pathname.replace(/\/+$/, "");
    } catch {
      path = "";
    }
    const answer = path === `/${agent}` ? url : null;
    served.set(agent, { url: answer, at: now() });
    return answer;
  };
}
