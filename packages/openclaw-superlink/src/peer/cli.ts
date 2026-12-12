#!/usr/bin/env node
// Peer CLI with injected configuration and secret-free status output.

import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { HubClient } from "../hub-client/client.js";
import { collectHostInventory, hostSkillTargets } from "../inventory/host.js";
import { startSkillPoller, writeOverride, type SkillPoller, type SkillTarget } from "../inventory/executor.js";
import type { AgentRuntime, ReportedAgent } from "../hub-client/types.js";
import { listProfiles } from "../inventory/hermesprofiles.js";
import { joinPairing, type ConfirmFn, type DisplayFn, type PairingVerification } from "./join.js";
import {
  PeerIdentityStore,
  resolveConfigDir,
  resolveHubBaseUrl,
  isSecureHubUrl,
  isPinnedHubUrl,
  ENV_ALLOW_INSECURE_HUB,
  ENV_HUB_URL,
  type ConfigLocationOptions,
} from "./identity.js";
import { PeerConnection, type PeerConnectionConfig } from "./wss-client.js";
import { createNativeAdapterDispatcher } from "./dispatch.js";
import {
  A2aNativeAdapter,
  resolveA2aBaseUrl,
  staticBearer,
  ENV_A2A_BASE_URL,
  type FetchLike as A2aFetchLike,
} from "./a2a-adapter.js";
import { FileA2aContextStore } from "./a2a-context-store.js";
import { PeerAgentReporter } from "./agent-report.js";
import {
  createReconciler,
  currentCtx,
  defaultExec,
  installService,
  loadEnvFileFromArgv,
  serviceStatus,
  uninstallService,
  type ServiceCtx,
  type ServiceIO,
} from "./autostart.js";
import {
  resolveA2aBearer,
  resolveA2aTimeoutMs,
  resolveHeartbeatIntervalMs,
  resolveBackoffConfig,
  ENV_A2A_BEARER,
} from "./run-config.js";

export interface CliDeps {
  store: PeerIdentityStore;
  makeHub: (baseUrl: string) => HubClient;
  confirm: ConfirmFn;
  display: DisplayFn;
  out: (line: string) => void;
  err: (line: string) => void;
  makeConnection?: (cfg: PeerConnectionConfig) => PeerConnection;
  a2aFetch?: A2aFetchLike;
  reportFetch?: typeof fetch;
  waitForShutdown?: () => Promise<void>;
  env?: Record<string, string | undefined>;
  /** Test seam: how autostart commands run and which machine they describe. */
  serviceIO?: ServiceIO;
  serviceCtx?: ServiceCtx;
}

/** Parse `--key value` / `--key=value` flags from argv (bare args ignored). */
export function parseFlags(argv: readonly string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined || !a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq !== -1) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[a.slice(2)] = next;
        i++;
      } else {
        flags[a.slice(2)] = "";
      }
    }
  }
  return flags;
}

/** Dispatch a parsed command. Returns a process-style exit code (0 ok). */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);

  switch (command) {
    case "join":
      return cmdJoin(flags, deps);
    case "status":
      return cmdStatus(deps);
    case "leave":
      return cmdLeave(deps);
    case "run":
      return cmdRun(flags, deps);
    case "service":
      return cmdService(rest, deps);
    default:
      deps.err(`usage: superlink-peer <join|status|leave|run|service>`);
      return 2;
  }
}

async function cmdJoin(flags: Record<string, string>, deps: CliDeps): Promise<number> {
  const token = flags["token"];
  const hubBaseUrl = flags["hub"];
  if (!token || !hubBaseUrl) {
    deps.err("join requires --token <token> --hub <url>");
    return 2;
  }
  const env = deps.env ?? process.env;
  if (!isSecureHubUrl(hubBaseUrl, { env })) {
    deps.err(`join requires an https:// --hub URL (set ${ENV_ALLOW_INSECURE_HUB}=1 for insecure dev mode)`);
    return 2;
  }
  try {
    const res = await joinPairing(
      { token, hubBaseUrl },
      { hub: deps.makeHub(hubBaseUrl), store: deps.store, confirm: deps.confirm, display: deps.display },
    );
    if (!res.approved) {
      deps.out("join aborted: verification not confirmed");
      return 1;
    }
    deps.out(`joined: peerId=${res.peerId} pairingId=${res.pairingId} state=${res.state}`);
    return 0;
  } catch (e) {
    deps.err(`join failed: ${e instanceof Error ? e.message : "unknown error"}`);
    return 1;
  }
}

function cmdStatus(deps: CliDeps): number {
  const meta = deps.store.loadMetadata();
  if (meta === null) {
    deps.out("not paired");
    return 0;
  }
  deps.out(`peerId=${meta.peerId}`);
  deps.out(`pairingId=${meta.pairingId}`);
  deps.out(`hubBaseUrl=${meta.hubBaseUrl}`);
  deps.out(`ownerAFingerprint=${meta.ownerAFingerprint}`);
  deps.out(`state=${meta.state ?? "unknown"}`);
  return 0;
}

function cmdLeave(deps: CliDeps): number {
  const had = deps.store.hasKey() || deps.store.loadMetadata() !== null;
  deps.store.clear();
  deps.out(had ? "left: persisted identity cleared" : "nothing to clear");
  return 0;
}

function parseIntFlag(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function defaultWaitForShutdown(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

/** `service install|uninstall|status`: keep this peer running across reboots with the OS service manager. */
async function cmdService(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  const flags = parseFlags(rest);
  const meta = deps.store.loadMetadata();
  if (meta === null) {
    deps.err("not paired; run `join` first");
    return 1;
  }
  const io = deps.serviceIO ?? { exec: defaultExec };
  try {
    const ctx = deps.serviceCtx ?? currentCtx(deps.store.configDir, meta.peerId);
    if (sub === "install") {
      deps.out(await installService(ctx, deps.env ?? process.env, io, { start: "start" in flags }));
      return 0;
    }
    if (sub === "uninstall") {
      deps.out(await uninstallService(ctx, io, { stop: "stop" in flags }));
      return 0;
    }
    if (sub === "status") {
      deps.out(`service: ${await serviceStatus(ctx, io)}`);
      return 0;
    }
  } catch (e) {
    deps.err(e instanceof Error ? e.message : "service command failed");
    return 1;
  }
  deps.err("usage: superlink-peer service <install [--start]|uninstall [--stop]|status>");
  return 2;
}

// A2A bearer stays env-only to avoid shell history and process listings.
async function cmdRun(flags: Record<string, string>, deps: CliDeps): Promise<number> {
  const env = deps.env ?? process.env;

  const meta = deps.store.loadMetadata();
  const keyPair = deps.store.loadKeyPair();
  if (meta === null || keyPair === null) {
    deps.err("not paired; run `join` first");
    return 1;
  }

  const a2aUrlFlag = flags["a2a-url"];
  const a2aBaseUrl = resolveA2aBaseUrl({ ...(a2aUrlFlag !== undefined ? { baseUrl: a2aUrlFlag } : {}), env });
  if (!a2aBaseUrl) {
    deps.err(`run requires --a2a-url <url> or ${ENV_A2A_BASE_URL} to be set`);
    return 2;
  }

  const bearer = resolveA2aBearer({ env });
  if (!bearer) {
    deps.err(`run requires ${ENV_A2A_BEARER} to be set`);
    return 2;
  }

  const heartbeatFlag = parseIntFlag(flags["heartbeat-ms"]);
  if (flags["heartbeat-ms"] !== undefined && heartbeatFlag === undefined) {
    deps.err(`warning: ignoring invalid --heartbeat-ms value "${flags["heartbeat-ms"]}"; using default`);
  }
  const heartbeatIntervalMs = resolveHeartbeatIntervalMs({
    ...(heartbeatFlag !== undefined ? { heartbeatIntervalMs: heartbeatFlag } : {}),
    env,
  });
  const backoffBaseFlag = parseIntFlag(flags["backoff-base-ms"]);
  if (flags["backoff-base-ms"] !== undefined && backoffBaseFlag === undefined) {
    deps.err(`warning: ignoring invalid --backoff-base-ms value "${flags["backoff-base-ms"]}"; using default`);
  }
  const backoffMaxFlag = parseIntFlag(flags["backoff-max-ms"]);
  if (flags["backoff-max-ms"] !== undefined && backoffMaxFlag === undefined) {
    deps.err(`warning: ignoring invalid --backoff-max-ms value "${flags["backoff-max-ms"]}"; using default`);
  }
  const backoff = resolveBackoffConfig({
    ...(backoffBaseFlag !== undefined ? { backoffBaseMs: backoffBaseFlag } : {}),
    ...(backoffMaxFlag !== undefined ? { backoffMaxMs: backoffMaxFlag } : {}),
    env,
  });
  const a2aTimeoutFlag = parseIntFlag(flags["a2a-timeout-ms"]);
  if (flags["a2a-timeout-ms"] !== undefined && a2aTimeoutFlag === undefined) {
    deps.err(`warning: ignoring invalid --a2a-timeout-ms value "${flags["a2a-timeout-ms"]}"; using default`);
  }
  const a2aTimeoutMs = resolveA2aTimeoutMs({
    ...(a2aTimeoutFlag !== undefined ? { a2aTimeoutMs: a2aTimeoutFlag } : {}),
    env,
  });

  const contextStore = new FileA2aContextStore(deps.store.configDir);
  const adapter = new A2aNativeAdapter({
    baseUrl: a2aBaseUrl,
    bearer: staticBearer(bearer),
    contextStore,
    ...(deps.a2aFetch ? { fetch: deps.a2aFetch } : {}),
    ...(a2aTimeoutMs !== undefined ? { timeoutMs: a2aTimeoutMs } : {}),
  });

  const onInbound = createNativeAdapterDispatcher({
    adapter,
    envelope: { now: Date.now, newMessageId: randomUUID },
    onDispatchError: (err) =>
      deps.err(`dispatch error: ${err instanceof Error ? err.message : "unknown error"}`),
  });

  // Persisted URLs require HTTPS and an operator pin.
  if (!isSecureHubUrl(meta.hubBaseUrl, { env })) {
    deps.err(
      `run: persisted Hub URL is not https://; only https:// Hub URLs are allowed ` +
        `(set ${ENV_ALLOW_INSECURE_HUB}=1 for insecure dev mode); refusing to connect`,
    );
    return 1;
  }
  if (!isPinnedHubUrl(meta.hubBaseUrl, { env })) {
    deps.err(
      `run: ${ENV_HUB_URL} is required and must exactly match the persisted Hub URL ` +
        `(unset or mismatched); refusing to connect`,
    );
    return 1;
  }

  // The Hub wakes this peer the moment a skill command is queued; the timer below is only a fallback.
  let skillPoller: SkillPoller | undefined;
  const makeConnection = deps.makeConnection ?? ((cfg: PeerConnectionConfig) => new PeerConnection(cfg));
  const conn = makeConnection({
    hubBaseUrl: meta.hubBaseUrl,
    peerId: meta.peerId,
    privateKey: keyPair.privateKey,
    heartbeatIntervalMs,
    backoff,
    onInbound,
    onConnected: () => deps.out("connected"),
    onWake: () => skillPoller?.poke(),
    onInvalidInbound: (reason) => deps.err(`invalid inbound: ${reason}`),
  });

  conn.start();
  const hermesProfiles = env["OPENCLAW_SUPERLINK_RUNTIME"] === "hermes" && env["OPENCLAW_SUPERLINK_AGENT_ADMIN"] === "1" && !!env["OPENCLAW_SUPERLINK_CONFIG_FILE"];
  const reporter = new PeerAgentReporter({
    a2aBaseUrl,
    bearer,
    peerId: meta.peerId,
    privateKey: keyPair.privateKey,
    hub: deps.makeHub(meta.hubBaseUrl),
    ...(["openclaw", "hermes", "claude", "codex"].includes(env["OPENCLAW_SUPERLINK_RUNTIME"] ?? "")
      ? { runtime: env["OPENCLAW_SUPERLINK_RUNTIME"] as AgentRuntime }
      : {}),
    ...(env["OPENCLAW_SUPERLINK_SKILLS_DIR"] ? { skillsDir: env["OPENCLAW_SUPERLINK_SKILLS_DIR"] } : {}),
    ...(env["OPENCLAW_SUPERLINK_HOST_INVENTORY"] === "1" || hermesProfiles
      ? {
          extraAgents: async () => {
            const out: ReportedAgent[] = [];
            if (env["OPENCLAW_SUPERLINK_HOST_INVENTORY"] === "1") {
              const inv = await collectHostInventory();
              out.push(...inv.claude, ...inv.codex);
            }
            if (hermesProfiles) {
              // The default profile is the card agent itself; every other profile is its own agent on the map.
              for (const p of await listProfiles(env["OPENCLAW_SUPERLINK_CONFIG_FILE"]!)) {
                if (p.id !== "default") out.push({ id: p.id, name: p.id, description: "Hermes profile", runtime: "hermes" });
              }
            }
            return out;
          },
        }
      : {}),
    ...(deps.reportFetch ? { fetch: deps.reportFetch } : {}),
    log: (line) => deps.err(line),
  });
  // Tests that inject a2aFetch do not want a background card fetch unless they opt in via reportFetch.
  if (!deps.a2aFetch || deps.reportFetch) reporter.start();
  if (!deps.a2aFetch || deps.reportFetch) {
    const hub = deps.makeHub(meta.hubBaseUrl);
    const targets: SkillTarget[] = [];
    const rt = env["OPENCLAW_SUPERLINK_RUNTIME"];
    const dir = env["OPENCLAW_SUPERLINK_SKILLS_DIR"];
    const afterWrite = (): Promise<void> => reporter.reportOnce();
    const over = writeOverride(env);
    if (dir && (rt === "hermes" || rt === "openclaw")) targets.push({ runtime: rt, rootFor: () => dir, afterWrite, ...(env["OPENCLAW_SUPERLINK_CONFIG_FILE"] ? { configFile: env["OPENCLAW_SUPERLINK_CONFIG_FILE"] } : {}), ...(rt === "hermes" && env["OPENCLAW_SUPERLINK_AGENT_ADMIN"] === "1" ? { agentAdmin: true } : {}), ...over });
    if (env["OPENCLAW_SUPERLINK_HOST_INVENTORY"] === "1") targets.push(...hostSkillTargets().map((t) => ({ ...t, afterWrite, ...over })));
    if (targets.length > 0) {
      const base = { peerId: meta.peerId, privateKey: keyPair.privateKey };
      // Peer signatures are deterministic per second and the Hub rejects replays, so two runtimes claiming the same path within one second would collide (401). Space the calls out.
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
      // The Hub's switch (default on) installs or removes this machine's autostart service.
      const reconcile = createReconciler({
        ctx: () => deps.serviceCtx ?? currentCtx(deps.store.configDir, meta.peerId),
        env,
        io: deps.serviceIO ?? { exec: defaultExec },
        log: (l) => deps.err(l),
        report: (state) => void hub.reportPeerServiceState({ ...base, state }).catch((e: unknown) => deps.err(`service state not reported: ${e instanceof Error ? e.message : "error"}`)),
      });
      skillPoller = startSkillPoller(
        {
          claim: (runtime) => spaced(() => hub.claimPeerSkillCommands({ ...base, runtime })),
          finish: (id, ok, message, content) => spaced(() => hub.finishPeerSkillCommand({ ...base, id, ok, message, content })),
        },
        () => targets,
        (l) => deps.err(l),
        60_000,
        (want) => void reconcile(want),
      );
      deps.out(`skill management for: ${targets.map((t) => t.runtime).join(", ")}`);
    }
  }
  deps.out("peer running; press Ctrl+C to stop");

  try {
    await (deps.waitForShutdown ?? defaultWaitForShutdown)();
  } finally {
    skillPoller?.stop();
    reporter.stop();
    conn.stop();
  }
  deps.out("stopped");
  return 0;
}

// Require explicit out-of-band confirmation.
export function stdoutDisplay(out: (line: string) => void): DisplayFn {
  return (v: PairingVerification) => {
    out("verify OUT-OF-BAND that these match the owner's screen:");
    out(`  SAS:               ${v.sas}`);
    out(`  ownerAFingerprint: ${v.ownerAFingerprint}`);
    out(`  peerBFingerprint:  ${v.peerBFingerprint}`);
  };
}

export function stdinConfirm(): ConfirmFn {
  return () =>
    new Promise<boolean>((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.question("confirm these match? [y/N] ", (answer) => {
        rl.close();
        resolve(/^y(es)?$/i.test(answer.trim()));
      });
    });
}

export async function main(argv: readonly string[], loc: ConfigLocationOptions = {}): Promise<number> {
  // `--env-file` (used by the autostart service) must be applied before the config dir and Hub URL are resolved.
  try {
    loadEnvFileFromArgv(argv, process.env);
  } catch (e) {
    process.stderr.write(`cannot read --env-file: ${e instanceof Error ? e.message : "error"}\n`);
    return 2;
  }
  const store = new PeerIdentityStore(resolveConfigDir(loc));
  const out = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  const err = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };
  const envHub = resolveHubBaseUrl(loc);
  return runCli(argv, {
    store,
    makeHub: (baseUrl) => new HubClient({ baseUrl: baseUrl || envHub || "" }),
    confirm: stdinConfirm(),
    display: stdoutDisplay(out),
    out,
    err,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
