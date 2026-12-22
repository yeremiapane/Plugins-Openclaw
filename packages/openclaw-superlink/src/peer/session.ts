// Background work that makes a joined peer visible and configurable:
// the agent card report and the skill-command poller.

import type { KeyObject } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { HubClient } from "../hub-client/client.js";
import type { AgentRuntime, ReportedAgent, ReportedSkill } from "../hub-client/types.js";
import { commandOnPath } from "../inventory/bin.js";
import { collectHostInventory, hostSkillTargets } from "../inventory/host.js";
import { startSkillPoller, writeOverride, type SkillPoller, type SkillTarget } from "../inventory/executor.js";
import { listProfiles } from "../inventory/hermesprofiles.js";
import { collectOwnerAgents, freshConfig, workspaceSkillsDir } from "../owner/agent-report.js";
import { scanSkillsDir } from "../inventory/skills.js";
import { HealthCollector, HealthReporter } from "../health/collect.js";
import { PeerAgentReporter } from "./agent-report.js";
import { applyRuntimeDefaults } from "./local-agent.js";
import { createReconciler, currentCtx, defaultExec, type ServiceCtx, type ServiceIO } from "./autostart.js";

export interface PeerSession {
  poke(): void;
  stop(): void;
}

const RUNTIMES = ["openclaw", "hermes", "claude", "codex"] as const;
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Directory of one Hermes profile, or undefined when `agentId` is not a profile name. */
export function hermesProfileHome(configFile: string, agentId: string): string | undefined {
  if (agentId === "default" || !PROFILE_ID.test(agentId)) return undefined;
  return join(dirname(configFile), "profiles", agentId);
}

/**
 * Paths a skill or settings command must touch. A real profile directory wins;
 * the card agent, which has no profile directory, keeps the install defaults.
 */
export function resolveHermesPaths(opts: {
  configFile: string;
  skillsDir: string;
  agentId: string;
  exists?: (path: string) => boolean;
}): { configFile: string; skillsDir: string } {
  const home = hermesProfileHome(opts.configFile, opts.agentId);
  const exists = opts.exists ?? existsSync;
  if (home !== undefined && exists(home)) {
    return { configFile: join(home, basename(opts.configFile)), skillsDir: join(home, "skills") };
  }
  return { configFile: opts.configFile, skillsDir: opts.skillsDir };
}

/** One dashboard card per Hermes profile, with the skills stored in that profile, not the default folder. */
export async function reportedHermesProfiles(configFile: string, profiles: { id: string }[], scan: (dir: string) => Promise<ReportedSkill[]> = scanSkillsDir): Promise<ReportedAgent[]> {
  const rows = await Promise.all(profiles.map(async (p) => {
    if (p.id === "default") return undefined;
    const home = hermesProfileHome(configFile, p.id);
    const skills = home === undefined ? [] : await scan(join(home, "skills")).catch(() => []);
    const agent: ReportedAgent = { id: p.id, name: p.id, description: "Hermes profile", runtime: "hermes" };
    if (skills.length > 0) agent.skills = skills;
    return agent;
  }));
  return rows.filter((row): row is ReportedAgent => row !== undefined).sort((a, b) => a.id.localeCompare(b.id));
}

export function startPeerSession(opts: {
  env: Record<string, string | undefined>;
  configDir: string;
  peerId: string;
  privateKey: KeyObject;
  hubBaseUrl: string;
  makeHub: (baseUrl: string) => HubClient;
  a2aBaseUrl: string;
  bearer: string;
  out: (line: string) => void;
  err: (line: string) => void;
  reportFetch?: typeof fetch;
  /** Unit tests that fake the A2A message path skip the card fetch and the poller. */
  pauseBackground?: boolean;
  serviceIO?: ServiceIO;
  serviceCtx?: ServiceCtx;
}): PeerSession {
  if (opts.pauseBackground) return { poke() {}, stop() {} };

  const env = opts.env;
  // Where this agent keeps its settings and skills, so its agents show and the Configuration page can answer.
  // Reading only: changing anything stays off until the machine owner turns it on (`superlink manage on`).
  applyRuntimeDefaults(env);
  let skillPoller: SkillPoller | undefined;
  const hermesProfiles = env["SUPERLINK_RUNTIME"] === "hermes" && env["SUPERLINK_AGENT_ADMIN"] === "1" && !!env["SUPERLINK_CONFIG_FILE"];
  const openclawAgents = env["SUPERLINK_RUNTIME"] === "openclaw" && !!env["SUPERLINK_CONFIG_FILE"];
  const reporter = new PeerAgentReporter({
    a2aBaseUrl: opts.a2aBaseUrl,
    bearer: opts.bearer,
    peerId: opts.peerId,
    privateKey: opts.privateKey,
    hub: opts.makeHub(opts.hubBaseUrl),
    env,
    ...(RUNTIMES.includes(env["SUPERLINK_RUNTIME"] as (typeof RUNTIMES)[number])
      ? { runtime: env["SUPERLINK_RUNTIME"] as AgentRuntime }
      : {}),
    ...(env["SUPERLINK_SKILLS_DIR"] ? { skillsDir: env["SUPERLINK_SKILLS_DIR"] } : {}),
    ...(env["SUPERLINK_HOST_INVENTORY"] === "1" || hermesProfiles || openclawAgents
      ? {
          extraAgents: async () => {
            const out: ReportedAgent[] = [];
            if (env["SUPERLINK_HOST_INVENTORY"] === "1") {
              const inv = await collectHostInventory();
              out.push(...inv.claude, ...inv.codex);
            }
            if (hermesProfiles) {
              out.push(...await reportedHermesProfiles(env["SUPERLINK_CONFIG_FILE"]!, await listProfiles(env["SUPERLINK_CONFIG_FILE"]!)));
            }
            if (openclawAgents) out.push(...await collectOwnerAgents(freshConfig(env["SUPERLINK_CONFIG_FILE"], undefined)));
            return out;
          },
        }
      : {}),
    ...(opts.reportFetch ? { fetch: opts.reportFetch } : {}),
    log: (line) => opts.err(line),
  });
  reporter.start();

  // Tell the admin when this machine's channels or model logins break.
  const healthCollector = new HealthCollector({ runtime: env["SUPERLINK_RUNTIME"] ?? "", env });
  const healthHub = opts.makeHub(opts.hubBaseUrl);
  const healthReporter = healthCollector.supported
    ? new HealthReporter({
        collector: healthCollector,
        send: (issues) => healthHub.reportPeerHealth({ peerId: opts.peerId, privateKey: opts.privateKey, issues }),
        log: (l) => opts.err(l),
      })
    : undefined;
  healthReporter?.start();

  const hub = opts.makeHub(opts.hubBaseUrl);
  const rt = env["SUPERLINK_RUNTIME"];
  const dir = env["SUPERLINK_SKILLS_DIR"];
  const configFile = env["SUPERLINK_CONFIG_FILE"];
  const afterWrite = (): Promise<void> => reporter.reportOnce().then(() => undefined);
  const over = writeOverride(env);
  let seenReady = rt === "hermes" || rt === "openclaw" ? commandOnPath(rt, env) : false;
  const buildTargets = (): SkillTarget[] => {
    const targets: SkillTarget[] = [];
    if (rt === "hermes" || rt === "openclaw") {
      const ready = commandOnPath(rt, env);
      if (ready !== seenReady) {
        seenReady = ready;
        void reporter.reportOnce();
      }
    }
    // Configuration is the runtime's own program. A card without that program is not an agent.
    if (dir && (rt === "hermes" || rt === "openclaw") && commandOnPath(rt, env)) {
      const paths = (agentId: string): { configFile: string | undefined; skillsDir: string } => {
        if (rt === "openclaw") return { configFile, skillsDir: workspaceSkillsDir(freshConfig(configFile, undefined), agentId, dir) };
        if (rt !== "hermes" || configFile === undefined) return { configFile, skillsDir: dir };
        const resolved = resolveHermesPaths({ configFile, skillsDir: dir, agentId });
        return { configFile: resolved.configFile, skillsDir: resolved.skillsDir };
      };
      targets.push({
        runtime: rt,
        rootFor: (agentId) => paths(agentId).skillsDir,
        afterWrite,
        ...(configFile ? { configFile, configFor: (agentId) => paths(agentId).configFile } : {}),
        ...(rt === "hermes" && env["SUPERLINK_AGENT_ADMIN"] === "1" ? { agentAdmin: true } : {}),
        ...over,
      });
    }
    if (env["SUPERLINK_HOST_INVENTORY"] === "1") {
      targets.push(...hostSkillTargets().map((t) => ({ ...t, afterWrite, ...over })));
    }
    return targets;
  };
  const initial = buildTargets();
  if ((dir && (rt === "hermes" || rt === "openclaw")) || env["SUPERLINK_HOST_INVENTORY"] === "1") {
    const base = { peerId: opts.peerId, privateKey: opts.privateKey };
    let lastCall = 0;
    let chain: Promise<unknown> = Promise.resolve();
    const spaced = <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = chain.then(async () => {
        const wait = 1100 - (Date.now() - lastCall);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        lastCall = Date.now();
        return fn();
      });
      chain = run.then(() => undefined, () => undefined);
      return run;
    };
    const reconcile = createReconciler({
      ctx: () => opts.serviceCtx ?? currentCtx(opts.configDir, opts.peerId),
      env,
      io: opts.serviceIO ?? { exec: defaultExec },
      log: (l) => opts.err(l),
      report: (state) => void hub.reportPeerServiceState({ ...base, state }).catch((e: unknown) => opts.err(`service state not reported: ${e instanceof Error ? e.message : "error"}`)),
    });
    skillPoller = startSkillPoller(
      {
        claim: (runtime) => spaced(() => hub.claimPeerSkillCommands({ ...base, runtime })),
        finish: (id, ok, message, content) => spaced(() => hub.finishPeerSkillCommand({ ...base, id, ok, message, content })),
        fetchPackage: (id) => spaced(() => hub.downloadPeerSkillPackage({ ...base, id })),
      },
      () => buildTargets(),
      (l) => opts.err(l),
      15_000,
      (want) => void reconcile(want),
    );
    if (initial.length > 0) opts.out(`skill management for: ${initial.map((t) => t.runtime).join(", ")}`);
  }

  return {
    poke: () => skillPoller?.poke(),
    stop: () => {
      skillPoller?.stop();
      reporter.stop();
      healthReporter?.stop();
    },
  };
}
