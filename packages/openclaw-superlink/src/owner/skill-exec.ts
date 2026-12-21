import { join } from "node:path";
import type { BackgroundService } from "../sdk/adapter.js";
import type { SkillCommand } from "../hub-client/types.js";
import { startSkillPoller, watchSkillWake, type SkillTarget } from "../inventory/executor.js";
import { agentEntriesFromConfig, freshConfig } from "./agent-report.js";

export interface OwnerSkillExecutorDeps {
  hub: {
    claimSkillCommands(runtime: "openclaw"): Promise<SkillCommand[]>;
    finishSkillCommand(id: string, ok: boolean, message: string, content?: string): Promise<void>;
    /** Optional: the Hub's wake stream, so a queued command is answered at once. */
    openSkillWake?(signal: AbortSignal): Promise<Response>;
    /** Optional: downloads an uploaded skill package, so an admin can install from a file. */
    downloadSkillPackage?(id: string): Promise<Response>;
  };
  log?: (line: string) => void;
  intervalMs?: number;
  /** true: reads only; false: writes allowed. Unset is read-only. */
  readOnly?: boolean;
  /** Agent add, rename and delete. Only when this machine set SUPERLINK_AGENT_ADMIN=1. */
  agentAdmin?: boolean;
  /** Re-report this machine's agents and skills after a change. */
  afterWrite?: () => Promise<void>;
  /** The gateway's settings file (openclaw.json), for the settings commands. */
  configFile?: string;
}

/** Applies skill commands for this OpenClaw's agents into `<workspace>/skills`. Opt-in by the caller. */
export class OwnerSkillExecutor implements BackgroundService {
  readonly name = "superlink-owner-skills";
  #stop: (() => void) | undefined;
  #config: unknown;
  readonly #d: OwnerSkillExecutorDeps;

  constructor(deps: OwnerSkillExecutorDeps) {
    this.#d = deps;
  }

  targets(): SkillTarget[] {
    return [
      {
        runtime: "openclaw",
        ...(this.#d.readOnly === undefined ? {} : { readOnly: this.#d.readOnly }),
        ...(this.#d.afterWrite ? { afterWrite: this.#d.afterWrite } : {}),
        ...(this.#d.configFile ? { configFile: this.#d.configFile } : {}),
        agentAdmin: this.#d.agentAdmin === true,
        rootFor: (agentId) => {
          const e = agentEntriesFromConfig(freshConfig(this.#d.configFile, this.#config)).find((a) => a.id === agentId);
          return e?.workspace === undefined ? undefined : join(e.workspace, "skills");
        },
      },
    ];
  }

  async start(): Promise<void> {
    await this.startWithContext(undefined);
  }

  async startWithContext(ctx: unknown): Promise<void> {
    this.#config = (ctx as { config?: unknown } | undefined)?.config;
    const poller = startSkillPoller(
      { claim: (r) => this.#d.hub.claimSkillCommands(r as "openclaw"), finish: (id, ok, m, content) => this.#d.hub.finishSkillCommand(id, ok, m, content), ...(this.#d.hub.downloadSkillPackage === undefined ? {} : { fetchPackage: (id: string) => this.#d.hub.downloadSkillPackage!(id) }) },
      () => this.targets(),
      this.#d.log,
      this.#d.intervalMs,
    );
    const hub = this.#d.hub;
    const unwatch = hub.openSkillWake ? watchSkillWake((sig) => hub.openSkillWake!(sig), poller.poke, this.#d.log) : undefined;
    this.#stop = () => {
      poller.stop();
      unwatch?.();
    };
  }

  async stop(): Promise<void> {
    this.#stop?.();
    this.#stop = undefined;
  }
}
