#!/usr/bin/env node
// Peer CLI with injected configuration and secret-free status output.

import { pathToFileURL } from "node:url";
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
import { appendAudit, applyLocalPolicy } from "./local-policy.js";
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
import { decodeInviteCode } from "./invite-code.js";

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
    if (!resolveA2aBaseUrl({ env }) || !resolveA2aBearer({ env })) {
      deps.out(`next: configure ${ENV_A2A_BASE_URL} and ${ENV_A2A_BEARER} locally to enable the agent connector`);
    }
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
  if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return null;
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

function startRunInBackground(out: (line: string) => void, err: (line: string) => void): void {
  const script = process.argv[1];
  if (!script) {
    err("join saved, but this process has no script path to start the connection");
    return;
  }
  const child = spawn(process.execPath, [script, "run"], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  out("join saved; peer connection started in the background");
}

export async function main(argv: readonly string[], loc: ConfigLocationOptions = {}): Promise<number> {
  // `--env-file` (used by the autostart service) must be applied before the config dir and Hub URL are resolved.
  try {
    adoptLegacyEnv(process.env);
    loadEnvFileFromArgv(argv, process.env);
  } catch (e) {
    process.stderr.write(`cannot read --env-file: ${e instanceof Error ? e.message : "error"}\n`);
    return 2;
  }
  const store = new PeerIdentityStore(resolveConfigDir(loc));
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
    confirm: stdinConfirm(),
    display: stdoutDisplay(out),
    out,
    err,
  });
  if (shouldStartRunAfterJoin(argv[0], code)) startRunInBackground(out, err);
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
