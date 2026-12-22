#!/usr/bin/env node
// Peer CLI with injected configuration and secret-free status output.

import { spawn } from "node:child_process";
import { closeSync, constants, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { HubClient } from "../hub-client/client.js";
import { joinPairing, type ConfirmFn, type DisplayFn, type PairingVerification } from "./join.js";
import {
  PeerIdentityStore,
  resolveConfigDir,
  resolveHubBaseUrl,
  isSecureHubUrl,
  isValidHubBaseUrl,
  hubUrlPinned,
  ENV_ALLOW_INSECURE_HUB,
  ENV_HUB_URL,
  type ConfigLocationOptions,
} from "./identity.js";
import { PeerConnection, type PeerConnectionConfig } from "./wss-client.js";
import { createNativeAdapterDispatcher } from "./dispatch.js";
import { createAgentRouter } from "./agent-route.js";
import { appendAudit, applyLocalPolicy, readLocalPolicy, writeLocalPolicy } from "./local-policy.js";
import {
  A2aNativeAdapter,
  resolveA2aBaseUrl,
  staticBearer,
  ENV_A2A_BASE_URL,
  type FetchLike as A2aFetchLike,
} from "./a2a-adapter.js";
import { FileA2aContextStore } from "./a2a-context-store.js";
import { startPeerSession } from "./session.js";
import {
  currentCtx,
  defaultExec,
  installService,
  loadEnvFileFromArgv,
  loadEnvFileIfPresent,
  AGENT_ENV_FILE,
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
import { adoptLegacyEnv } from "../shared/env-compat.js";
import { isMainModule } from "../shared/main-module.js";
import { decodeInviteCode } from "./invite-code.js";
import { cmdAnswer, cmdAsk, cmdClarify, cmdLinks } from "./links.js";
import { WorkspaceAttachmentSink } from "./attachment-sink.js";
import { HubAttachmentDownloader } from "./hub-downloader.js";
import { resolveWorkspaceRoot } from "./run-config.js";
import { provisionLocalAgent, type LocalAgentIO } from "./local-agent.js";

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
  /**
   * Asks the machine's owner a yes/no question in the terminal. Absent (or answering undefined) means nobody can be
   * asked, e.g. a script or a container supervisor: the setting is then left undecided, which means "off".
   */
  askYesNo?: (question: string) => Promise<boolean | undefined>;
  /** Test seam: the pause between answer polls of `ask`. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * After a join, find the AI agent on this machine and link it (token, URL, saved privately). Only the real entry
   * points set this; the value overrides how the agent is probed and configured (tests).
   */
  autoLink?: Pick<LocalAgentIO, "probe" | "exec" | "newToken">;
}

/** A flag repeated on the command line keeps every value (newline-joined) for the flags that take several. */
const REPEATABLE_FLAGS = new Set(["attach"]);
function addFlag(flags: Record<string, string>, key: string, value: string): void {
  flags[key] = REPEATABLE_FLAGS.has(key) && flags[key] !== undefined ? `${flags[key]}\n${value}` : value;
}

/** Parse `--key value` / `--key=value` flags from argv (bare args ignored). */
export function parseFlags(argv: readonly string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined || !a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq !== -1) {
      addFlag(flags, a.slice(2, eq), a.slice(eq + 1));
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        addFlag(flags, a.slice(2), next);
        i++;
      } else {
        flags[a.slice(2)] = "";
      }
    }
  }
  return flags;
}

function positionalArgs(argv: readonly string[]): string[] {
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if (arg.includes("=")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) i++;
  }
  return positional;
}

/** Dispatch a parsed command. Returns a process-style exit code (0 ok). */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);

  switch (command) {
    case "join":
      return cmdJoin(flags, positionalArgs(rest), deps);
    case "status":
      return cmdStatus(deps);
    case "link":
      return cmdLink(flags, deps);
    case "manage":
      return cmdManage(positionalArgs(rest), flags, deps);
    case "leave":
      return cmdLeave(deps);
    case "run":
      return cmdRun(flags, deps);
    case "service":
      return cmdService(rest, deps);
    case "links":
    case "ask":
    case "answer":
    case "clarify":
      return cmdLinkCommand(command, flags, positionalArgs(rest), deps);
    default:
      deps.err(`usage: superlink-peer <join|link|manage|status|leave|run|service|links|ask|answer|clarify>`);
      return 2;
  }
}

/** For a peer that is already paired but not linked to its local agent (paired before 1.28.3, or the agent was not up yet). */
const MANAGE_QUESTION =
  "Allow the SuperLink admin to change this machine's agent settings and skills from the dashboard? [y/N] ";

const manageState = (deps: CliDeps): string => {
  const p = readLocalPolicy(deps.store.configDir);
  return p.skillWrite === true ? "on" : p.skillWrite === false ? "off (you chose off)" : "off (not decided yet)";
};

/**
 * The owner of this machine decides whether the dashboard may change its agent configuration and skills. Nothing is
 * decided for them: no answer means off. `manage on|off` changes it later and takes effect without a restart.
 */
async function askManageOnce(deps: CliDeps): Promise<void> {
  if (readLocalPolicy(deps.store.configDir).skillWrite !== undefined) return; // already decided
  const answer = deps.askYesNo === undefined ? undefined : await deps.askYesNo(MANAGE_QUESTION);
  if (answer === undefined) {
    deps.out("remote management of this machine is off. Turn it on when you want the dashboard Configuration page: superlink manage on");
    return;
  }
  setManage(deps, answer);
}

function setManage(deps: CliDeps, on: boolean, agents?: boolean): void {
  const cur = readLocalPolicy(deps.store.configDir);
  writeLocalPolicy(deps.store.configDir, { ...cur, skillWrite: on, ...(agents === undefined ? {} : { agentAdmin: agents }) });
  appendAudit(deps.store.configDir, { event: "manage", ok: true, detail: on ? "on" : "off" });
  deps.out(
    on
      ? "remote management: ON. The admin can change this machine's agent settings and skills. Turn it off: superlink manage off"
      : "remote management: OFF. The dashboard can read but not change this machine. Turn it on: superlink manage on",
  );
}

function cmdManage(positional: string[], flags: Record<string, string>, deps: CliDeps): number {
  const mode = positional[0];
  if (mode === undefined || mode === "status") {
    const p = readLocalPolicy(deps.store.configDir);
    deps.out(`remote management: ${manageState(deps)}`);
    deps.out(`agent administration (Hermes profiles): ${p.agentAdmin === true ? "on" : "off"}`);
    return 0;
  }
  if (mode !== "on" && mode !== "off") {
    deps.err("usage: superlink manage [on|off|status] [--agents]");
    return 2;
  }
  setManage(deps, mode === "on", mode === "off" ? false : flags["agents"] !== undefined ? true : undefined);
  return 0;
}

async function cmdLink(flags: Record<string, string>, deps: CliDeps): Promise<number> {
  const env = deps.env ?? process.env;
  if (flags["a2a-url"]) env[ENV_A2A_BASE_URL] = flags["a2a-url"];
  const local = await provisionLocalAgent({ env, configDir: deps.store.configDir, ...(deps.autoLink ?? {}) });
  if (!local.ready) {
    deps.err(`link failed: ${local.reason}`);
    return 1;
  }
  deps.out(
    local.how === "registered"
      ? `local agent: ${local.url} (a token was created and registered in OpenClaw)`
      : local.saved
        ? `local agent: ${local.url} (settings saved privately)`
        : `local agent: ${local.url} (already linked)`,
  );
  await askManageOnce(deps);
  return 0;
}

async function cmdJoin(flags: Record<string, string>, positional: string[], deps: CliDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const code = flags["code"] || positional[0];
  let token = flags["token"];
  let hubBaseUrl = flags["hub"];
  if (code !== undefined) {
    if ((flags["code"] !== undefined ? positional.length > 0 : positional.length > 1) || flags["token"] !== undefined || flags["hub"] !== undefined) {
      deps.err("join accepts either <KODE> / --code <KODE> or --token <token> --hub <url>");
      return 2;
    }
    try {
      const invite = decodeInviteCode(code);
      token = invite.token;
      hubBaseUrl = invite.hub;
    } catch {
      deps.err("join requires a valid SuperLink invite code");
      return 2;
    }
  }
  if (token === undefined || token === "") token = env["SUPERLINK_JOIN_TOKEN"];
  if (hubBaseUrl === undefined || hubBaseUrl === "") hubBaseUrl = env["SUPERLINK_JOIN_HUB"];
  if (!token || !hubBaseUrl) {
    deps.err("join requires <KODE> or --token <token> --hub <url>");
    return 2;
  }
  if (!isValidHubBaseUrl(hubBaseUrl)) {
    deps.err("join requires a valid Hub URL");
    return 2;
  }
  if (!isSecureHubUrl(hubBaseUrl, { env })) {
    deps.err(`join requires an https:// Hub URL (set ${ENV_ALLOW_INSECURE_HUB}=1 for insecure dev mode)`);
    return 2;
  }
  if (((env[ENV_HUB_URL] ?? "") !== "" || deps.store.loadHubPin() !== undefined) && !hubUrlPinned(deps.store, hubBaseUrl, env)) {
    deps.err("join Hub URL does not match this peer's local pin");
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
    deps.store.saveHubPin(hubBaseUrl);
    deps.out(`joined: peerId=${res.peerId} pairingId=${res.pairingId} state=${res.state}`);
    if (deps.autoLink !== undefined) {
      const local = await provisionLocalAgent({ env, configDir: deps.store.configDir, ...deps.autoLink });
      if (local.ready) {
        deps.out(
          local.how === "registered"
            ? `local agent: ${local.url} (a token was created and registered in OpenClaw)`
            : local.saved
              ? `local agent: ${local.url} (settings saved privately)`
              : `local agent: ${local.url}`,
        );
      } else {
        deps.out(`paired, but this peer cannot answer yet: ${local.reason}`);
      }
      await askManageOnce(deps);
    } else if (!resolveA2aBaseUrl({ env }) || !resolveA2aBearer({ env })) {
      deps.out(`next: configure ${ENV_A2A_BASE_URL} and ${ENV_A2A_BEARER} locally to enable the agent connector`);
    }
    return 0;
  } catch (e) {
    deps.err(`join failed: ${e instanceof Error ? e.message : "unknown error"}`);
    return 1;
  }
}

/** `links`, `ask`, `answer`: talk to other peers the admin has linked to this one. */
async function cmdLinkCommand(command: string, flags: Record<string, string>, positional: string[], deps: CliDeps): Promise<number> {
  const meta = deps.store.loadMetadata();
  const keyPair = deps.store.loadKeyPair();
  if (meta === null || keyPair === null) {
    deps.err("not paired; run `join` first");
    return 1;
  }
  const env = deps.env ?? process.env;
  // Same rule as `run`: never send a signed request to a Hub URL the operator has not pinned.
  if (!isSecureHubUrl(meta.hubBaseUrl, { env }) || !hubUrlPinned(deps.store, meta.hubBaseUrl, env)) {
    deps.err(`${command}: the saved Hub URL is not https or does not match this peer's pin; refusing to connect`);
    return 1;
  }
  const d = {
    hub: deps.makeHub(meta.hubBaseUrl),
    peerId: meta.peerId,
    privateKey: keyPair.privateKey,
    out: deps.out,
    err: deps.err,
    // Files an answer carries are saved under the peer's own config folder, in a per-conversation directory.
    sink: new WorkspaceAttachmentSink({ workspaceRoot: join(deps.store.configDir, "inbox") }),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
  };
  if (command === "links") return cmdLinks(d);
  if (command === "ask") return cmdAsk(flags, positional, d);
  if (command === "clarify") return cmdClarify(flags, positional, d);
  return cmdAnswer(positional, d);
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
    // Files that other agents send are saved under the workspace (or this peer's own inbox) and checked first.
    attachmentSink: new WorkspaceAttachmentSink({ workspaceRoot: resolveWorkspaceRoot({ env }) ?? join(deps.store.configDir, "inbox") }),
    attachmentDownloader: new HubAttachmentDownloader(deps.store, deps.makeHub),
    routeAgent: createAgentRouter({
      runtime: env["SUPERLINK_RUNTIME"],
      baseUrl: a2aBaseUrl,
      bearer: () => bearer,
      fetch: deps.a2aFetch ?? ((input, init) => fetch(input, init)),
    }),
  });

  const onInbound = createNativeAdapterDispatcher({
    adapter,
    envelope: { now: Date.now, newMessageId: randomUUID },
    onDispatchError: (err, inbound) => {
      appendAudit(deps.store.configDir, { event: String(inbound.type), ok: false, ...(inbound.conversationId ? { conversationId: inbound.conversationId } : {}) });
      deps.err(`dispatch error: ${err instanceof Error ? err.message : "unknown error"}`);
    },
    onDispatched: (_out, inbound) => appendAudit(deps.store.configDir, { event: String(inbound.type), ok: true, ...(inbound.conversationId ? { conversationId: inbound.conversationId } : {}) }),
  });

  // Persisted URLs require HTTPS and an operator pin.
  if (!isSecureHubUrl(meta.hubBaseUrl, { env })) {
    deps.err(
      `run: persisted Hub URL is not https://; only https:// Hub URLs are allowed ` +
        `(set ${ENV_ALLOW_INSECURE_HUB}=1 for insecure dev mode); refusing to connect`,
    );
    return 1;
  }
  if (!hubUrlPinned(deps.store, meta.hubBaseUrl, env)) {
    deps.err(
      `run: local hub.pin or ${ENV_HUB_URL} must exactly match the persisted Hub URL ` +
        `(unset or mismatched); refusing to connect`,
    );
    return 1;
  }

  // One live process per config dir. A second `run` (the container supervisor racing a
  // just-finished join, or a second shell) must not open another Hub connection.
  const releaseLock = acquireRunLock(deps.store.configDir);
  if (releaseLock === null) {
    deps.out("peer is already running");
    return 0;
  }

  // The Hub wakes this peer the moment a skill command is queued; the timer inside the session is only a fallback.
  let session: ReturnType<typeof startPeerSession> | undefined;
  let conn: PeerConnection | undefined;
  try {
    session = startPeerSession({
      env,
      configDir: deps.store.configDir,
      peerId: meta.peerId,
      privateKey: keyPair.privateKey,
      hubBaseUrl: meta.hubBaseUrl,
      makeHub: deps.makeHub,
      a2aBaseUrl,
      bearer,
      out: deps.out,
      err: deps.err,
      ...(deps.reportFetch ? { reportFetch: deps.reportFetch } : {}),
      pauseBackground: Boolean(deps.a2aFetch) && !deps.reportFetch,
      ...(deps.serviceIO ? { serviceIO: deps.serviceIO } : {}),
      ...(deps.serviceCtx ? { serviceCtx: deps.serviceCtx } : {}),
    });
    const makeConnection = deps.makeConnection ?? ((cfg: PeerConnectionConfig) => new PeerConnection(cfg));
    conn = makeConnection({
      hubBaseUrl: meta.hubBaseUrl,
      peerId: meta.peerId,
      privateKey: keyPair.privateKey,
      heartbeatIntervalMs,
      backoff,
      onInbound,
      onConnected: () => deps.out("connected"),
      onWake: () => session?.poke(),
      onInvalidInbound: (reason) => deps.err(`invalid inbound: ${reason}`),
    });
    conn.start();
    deps.out("peer running; press Ctrl+C to stop");
    await (deps.waitForShutdown ?? defaultWaitForShutdown)();
    deps.out("stopped");
    return 0;
  } finally {
    session?.stop();
    conn?.stop();
    releaseLock();
  }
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

/** Asks on the terminal; undefined when nobody is sitting there (no TTY), so scripts never decide for the owner. */
export function stdinAsk(): (question: string) => Promise<boolean | undefined> {
  return (question) =>
    new Promise((resolve) => {
      if (process.stdin.isTTY !== true) return resolve(undefined);
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.question(question, (answer) => {
        rl.close();
        resolve(/^y(es)?$/i.test(answer.trim()));
      });
    });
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

/** A container supervisor owns `run`. A normal install starts it right after join. */
export function shouldStartRunAfterJoin(command: string | undefined, code: number, env: NodeJS.ProcessEnv = process.env): boolean {
  return command === "join" && code === 0 && env["SUPERLINK_SUPERVISED"] !== "1" && env["SUPERLINK_NO_AUTORUN"] !== "1";
}

const RUN_LOCK = "peer.run.pid";

/** Exclusive pid file. Null when another live process already holds it. */
function acquireRunLock(dir: string): (() => void) | null {
  const path = join(dir, RUN_LOCK);
  const take = (): (() => void) | null => {
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        try {
          if (readFileSync(path, "utf8").trim() === String(process.pid)) unlinkSync(path);
        } catch {
          // The file is already gone.
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      return null;
    }
  };
  const got = take();
  if (got) return got;
  let pid = 0;
  try {
    pid = Number(readFileSync(path, "utf8"));
  } catch {
    pid = 0;
  }
  if (Number.isInteger(pid) && pid > 0 && holderAlive(pid)) return null;
  try {
    unlinkSync(path);
  } catch {
    return null;
  }
  return take();
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Process numbers are reused, most of all inside a container that was restarted: the pid file on the volume can name
 * a number that now belongs to the supervisor. Where /proc exists, the holder must really be a SuperLink process.
 */
export function holderIsPeer(commandLine: string, ownScript: string | undefined): boolean {
  const line = commandLine.replace(/\0/g, " ");
  return /superlink/i.test(line) || (ownScript !== undefined && ownScript !== "" && line.includes(ownScript));
}

function holderAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  if (!pidAlive(pid)) return false;
  let line: string;
  try {
    line = readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch {
    return true; // no /proc here (Windows, macOS): the pid check is all there is
  }
  return holderIsPeer(line, process.argv[1]);
}

export function startRunInBackground(out: (line: string) => void, err: (line: string) => void): void {
  const script = process.argv[1];
  if (!script) {
    err("join saved, but this process has no script path to start the connection");
    return;
  }
  const child = spawn(process.execPath, [script, "run"], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  out("join saved; peer connection started in the background");
}

/** Lets a caller that already owns the terminal (the installer) answer the pairing check itself. */
export interface MainIO {
  confirm?: ConfirmFn;
  display?: DisplayFn;
}

export async function main(argv: readonly string[], loc: ConfigLocationOptions = {}, io: MainIO = {}): Promise<number> {
  // `--env-file` (used by the autostart service) must be applied before the config dir and Hub URL are resolved.
  try {
    adoptLegacyEnv(process.env);
    loadEnvFileFromArgv(argv, process.env);
  } catch (e) {
    process.stderr.write(`cannot read --env-file: ${e instanceof Error ? e.message : "error"}\n`);
    return 2;
  }
  const store = new PeerIdentityStore(resolveConfigDir(loc));
  // The installer saves the local agent's URL and token here, so a later `run` needs no environment at all.
  loadEnvFileIfPresent(join(store.configDir, AGENT_ENV_FILE), process.env);
  applyLocalPolicy(process.env, store.configDir); // the machine owner's local switches (see local-policy.ts)
  const out = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  const err = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };
  const envHub = resolveHubBaseUrl(loc);
  const code = await runCli(argv, {
    store,
    makeHub: (baseUrl) => new HubClient({ baseUrl: baseUrl || envHub || "" }),
    confirm: io.confirm ?? stdinConfirm(),
    askYesNo: stdinAsk(),
    display: io.display ?? stdoutDisplay(out),
    out,
    err,
    autoLink: {},
  });
  if (shouldStartRunAfterJoin(argv[0], code)) startRunInBackground(out, err);
  return code;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
