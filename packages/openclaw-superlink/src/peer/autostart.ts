// Run the peer at boot / logon through the operating system's own service manager.
//
//   Windows  Scheduled Task (at logon, restarted on failure, re-checked every 5 minutes and after wake from sleep)
//   macOS    LaunchAgent    (RunAtLoad + KeepAlive)
//   Linux    systemd --user (Restart=always with no start limit, plus loginctl enable-linger)
//
// Settings (including the A2A bearer) live in a 0600 env file inside the peer's config dir, never
// in the unit definition or on a command line. Installing does NOT start a second copy by default:
// the process doing the install keeps running, and the service takes over at the next boot/logon.

import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PEER_ENV_KEYS, adoptLegacyEnv, modernName } from "../shared/env-compat.js";

export type ServicePlatform = "win32" | "darwin" | "linux";
export type ServiceState = "installed" | "not-installed" | "unavailable";

export interface ServiceCtx {
  platform: ServicePlatform;
  nodePath: string;
  cliPath: string;
  configDir: string;
  peerId: string;
  home: string;
  user: string;
  /** Windows "DOMAIN\\user" when known. */
  account?: string;
  uid?: number;
}

export interface Cmd {
  file: string;
  args: string[];
}
export interface ExecResult {
  code: number;
  out: string;
}
export type ExecFn = (file: string, args: string[]) => Promise<ExecResult>;

export interface ServiceIO {
  exec: ExecFn;
}

export const ENV_AUTOSTART_LOCAL = "SUPERLINK_AUTOSTART";
export const ENV_SERVICE = "SUPERLINK_SERVICE";

/** Real command runner. Never throws: a missing binary is code 127. */
export const defaultExec: ExecFn = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 30_000, windowsHide: true }, (err, stdout, stderr) => {
      const out = `${stdout ?? ""}${stderr ?? ""}`.trim();
      if (!err) return resolve({ code: 0, out });
      const code = typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 127;
      resolve({ code, out: out || err.message });
    });
  });

export function currentCtx(configDir: string, peerId: string, platform: NodeJS.Platform = process.platform): ServiceCtx {
  if (platform !== "win32" && platform !== "darwin" && platform !== "linux") {
    throw new Error(`autostart is not supported on ${platform}`);
  }
  let user = "";
  try {
    user = userInfo().username;
  } catch {
    user = process.env["USERNAME"] ?? process.env["USER"] ?? "";
  }
  const domain = process.env["USERDOMAIN"];
  return {
    platform,
    nodePath: process.execPath,
    cliPath: fileURLToPath(new URL("./cli.js", import.meta.url)),
    configDir,
    peerId,
    home: homedir(),
    user,
    ...(platform === "win32" && user !== "" ? { account: domain ? `${domain}\\${user}` : user } : {}),
    ...(typeof process.getuid === "function" ? { uid: process.getuid() } : {}),
  };
}

/** Short, filesystem- and unit-name-safe id for this peer. */
export function serviceName(peerId: string): string {
  const id = peerId.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^peer/, "").slice(0, 24);
  return `superlink-peer-${id || "x"}`;
}

function assertClean(v: string, what: string): void {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error(`${what} contains control characters`);
}

export const envPathOf = (ctx: ServiceCtx): string => join(ctx.configDir, "service.env");
export const logPathOf = (ctx: ServiceCtx): string => join(ctx.configDir, "peer.log");

// ---- env file -------------------------------------------------------------------------------

/** The settings the service must remember: the peer variables (PEER_ENV_KEYS, never owner secrets), pinned to this config dir. */
export function collectServiceEnv(env: Record<string, string | undefined>, configDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const src = adoptLegacyEnv({ ...env });
  for (const [k, v] of Object.entries(src)) {
    if (!PEER_ENV_KEYS.includes(k) || v === undefined || v === "") continue;
    if (k === ENV_SERVICE || k === ENV_AUTOSTART_LOCAL) continue;
    assertClean(v, k);
    out[k] = v;
  }
  out["SUPERLINK_PEER_CONFIG_DIR"] = configDir;
  out[ENV_SERVICE] = "1";
  return out;
}

export function renderEnvFile(vars: Record<string, string>): string {
  const lines = ["# Written by `superlink-peer service install`. Contains secrets: keep it private."];
  for (const k of Object.keys(vars).sort()) lines.push(`${k}=${vars[k]}`);
  return `${lines.join("\n")}\n`;
}

/** Only the known peer keys are honoured (old OPENCLAW_SUPERLINK_* names map to the new ones), so a tampered file cannot set PATH or NODE_OPTIONS. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const k = line.slice(0, eq).trim();
    const name = PEER_ENV_KEYS.includes(k) ? k : modernName(k);
    if (name === undefined || !PEER_ENV_KEYS.includes(name)) continue;
    out[name] = line.slice(eq + 1);
  }
  return out;
}

/** `--env-file <path>`: fill process.env without overriding anything already set. */
export function loadEnvFileFromArgv(argv: readonly string[], env: Record<string, string | undefined>): string | undefined {
  let path: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--env-file") path = argv[i + 1];
    else if (a !== undefined && a.startsWith("--env-file=")) path = a.slice("--env-file=".length);
  }
  if (!path) return undefined;
  const vars = parseEnvFile(readFileSync(path, "utf8"));
  for (const [k, v] of Object.entries(vars)) if (env[k] === undefined || env[k] === "") env[k] = v;
  return path;
}

/** The local-agent settings the installer saves in the peer config dir (0600). Read by every peer command. */
export const AGENT_ENV_FILE = "agent.env";

/** Same as `--env-file`, for a file that may not exist. Never overrides what is already set. */
export function loadEnvFileIfPresent(path: string, env: Record<string, string | undefined>): boolean {
  if (!existsSync(path)) return false;
  for (const [k, v] of Object.entries(parseEnvFile(readFileSync(path, "utf8")))) if (env[k] === undefined || env[k] === "") env[k] = v;
  return true;
}

/** Save the local agent's settings so no `.env` has to be written by hand. */
export function saveAgentEnv(configDir: string, vars: Record<string, string>): string {
  const path = join(configDir, AGENT_ENV_FILE);
  const lines = ["# Written by `superlink install`. Contains the agent token: keep it private."];
  for (const k of Object.keys(vars).sort()) {
    assertClean(vars[k]!, k);
    lines.push(`${k}=${vars[k]}`);
  }
  writePrivate(path, `${lines.join("\n")}\n`);
  return path;
}

// ---- unit definitions -----------------------------------------------------------------------

const xmlEscape = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

export interface Spec {
  name: string;
  /** Where the unit/plist/task XML is written. */
  unitPath: string;
  unit: Buffer;
}

/**
 * Windows only. A task that died with a console exit code (Ctrl+C, closed console: 0xC000013A, usually after sleep or
 * a logoff) is not a "failure" to Task Scheduler, so RestartOnFailure never fires. A time trigger with a start in the
 * past therefore repeats every 5 minutes from the moment the task is registered (a repeat on the logon trigger would
 * only begin at the next logon). MultipleInstancesPolicy=IgnoreNew makes a repeat a no-op while the peer runs, and the
 * system's "resumed from sleep" event starts it straight away.
 */
const WATCHDOG_INTERVAL = "PT5M";
const RESUME_QUERY =
  `<QueryList><Query Id="0" Path="System"><Select Path="System">*[System[Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1]]</Select></Query></QueryList>`;

export function buildSpec(ctx: ServiceCtx): Spec {
  for (const [k, v] of Object.entries({ nodePath: ctx.nodePath, cliPath: ctx.cliPath, configDir: ctx.configDir, home: ctx.home })) assertClean(v, k);
  const name = serviceName(ctx.peerId);
  const envFile = envPathOf(ctx);
  if (ctx.platform === "linux") {
    const q = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
    const unit = [
      "[Unit]",
      `Description=SuperLink peer (${name})`,
      "After=network-online.target",
      "Wants=network-online.target",
      // Never give up restarting: the default limit (5 starts in 10 s) would leave a flapping peer dead for good.
      "StartLimitIntervalSec=0",
      "",
      "[Service]",
      `ExecStart=${q(ctx.nodePath)} ${q(ctx.cliPath)} run --env-file ${q(envFile)}`,
      "Restart=always",
      "RestartSec=5",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n");
    return { name, unitPath: join(ctx.home, ".config", "systemd", "user", `${name}.service`), unit: Buffer.from(unit, "utf8") };
  }
  if (ctx.platform === "darwin") {
    const label = `io.openclaw.${name}`;
    const args = [ctx.nodePath, ctx.cliPath, "run", "--env-file", envFile].map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xmlEscape(logPathOf(ctx))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(logPathOf(ctx))}</string>
</dict>
</plist>
`;
    return { name: label, unitPath: join(ctx.home, "Library", "LaunchAgents", `${label}.plist`), unit: Buffer.from(plist, "utf8") };
  }
  // Windows: a hidden PowerShell wrapper redirects output to a log file and passes the exit code on, so a crash is restarted.
  const ps = (s: string): string => `'${s.replace(/'/g, "''")}'`;
  const command = `& ${ps(ctx.nodePath)} ${ps(ctx.cliPath)} run --env-file ${ps(envFile)} *>> ${ps(logPathOf(ctx))}; exit $LASTEXITCODE`;
  const account = ctx.account ?? ctx.user;
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>SuperLink peer (${xmlEscape(name)})</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>${xmlEscape(account)}</UserId></LogonTrigger>
    <TimeTrigger>
      <Repetition><Interval>${WATCHDOG_INTERVAL}</Interval></Repetition>
      <StartBoundary>2024-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
    <EventTrigger>
      <Enabled>true</Enabled>
      <Subscription>${xmlEscape(RESUME_QUERY)}</Subscription>
    </EventTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author"><UserId>${xmlEscape(account)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>powershell.exe</Command>
      <Arguments>${xmlEscape(`-NoProfile -NonInteractive -WindowStyle Hidden -Command "${command.replace(/"/g, '\\"')}"`)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
  return {
    name,
    unitPath: join(ctx.configDir, "service", `${name}.xml`),
    unit: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]),
  };
}

function commands(ctx: ServiceCtx, spec: Spec): {
  install: Cmd[];
  start: Cmd[];
  uninstall: Cmd[];
  stop: Cmd[];
  query: Cmd;
  probe?: Cmd;
} {
  if (ctx.platform === "linux") {
    const unit = `${spec.name}.service`;
    return {
      install: [
        { file: "systemctl", args: ["--user", "daemon-reload"] },
        { file: "systemctl", args: ["--user", "enable", unit] },
      ],
      start: [{ file: "systemctl", args: ["--user", "start", unit] }],
      uninstall: [{ file: "systemctl", args: ["--user", "disable", unit] }],
      stop: [{ file: "systemctl", args: ["--user", "stop", unit] }],
      query: { file: "systemctl", args: ["--user", "is-enabled", unit] },
      probe: { file: "systemctl", args: ["--user", "show-environment"] },
    };
  }
  if (ctx.platform === "darwin") {
    const dom = `gui/${ctx.uid ?? 501}`;
    return {
      install: [],
      start: [{ file: "launchctl", args: ["bootstrap", dom, spec.unitPath] }],
      uninstall: [],
      stop: [{ file: "launchctl", args: ["bootout", `${dom}/${spec.name}`] }],
      query: { file: "launchctl", args: ["print", `${dom}/${spec.name}`] },
    };
  }
  return {
    install: [{ file: "schtasks", args: ["/Create", "/TN", spec.name, "/XML", spec.unitPath, "/F"] }],
    start: [{ file: "schtasks", args: ["/Run", "/TN", spec.name] }],
    uninstall: [{ file: "schtasks", args: ["/Delete", "/TN", spec.name, "/F"] }],
    stop: [{ file: "schtasks", args: ["/End", "/TN", spec.name] }],
    query: { file: "schtasks", args: ["/Query", "/TN", spec.name] },
  };
}

/**
 * Bring an installed definition up to date without touching the settings file or the running peer: only the
 * unit/plist/task XML is rewritten and re-registered. Returns true when something changed.
 */
export async function refreshService(ctx: ServiceCtx, io: ServiceIO): Promise<boolean> {
  const spec = buildSpec(ctx);
  let current: Buffer | undefined;
  try {
    current = readFileSync(spec.unitPath);
  } catch {
    current = undefined;
  }
  if (current !== undefined && current.equals(spec.unit)) return false;
  writePrivate(spec.unitPath, spec.unit);
  // macOS: re-registering would stop the running peer, so the new plist is picked up at the next login.
  await must(io, commands(ctx, spec).install, "refresh");
  return true;
}

/** Is the autostart registered? macOS counts the plist file (the job itself may be unloaded until next login). */
export async function serviceStatus(ctx: ServiceCtx, io: ServiceIO): Promise<ServiceState> {
  const spec = buildSpec(ctx);
  const c = commands(ctx, spec);
  if (c.probe) {
    const p = await io.exec(c.probe.file, c.probe.args);
    if (p.code !== 0) return "unavailable";
  }
  if (ctx.platform === "darwin") return existsSync(spec.unitPath) ? "installed" : "not-installed";
  const q = await io.exec(c.query.file, c.query.args);
  if (ctx.platform === "linux") return q.code === 0 && /^enabled/.test(q.out) ? "installed" : "not-installed";
  if (q.code === 127) return "unavailable";
  return q.code === 0 ? "installed" : "not-installed";
}

function writePrivate(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, data, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows ignores POSIX modes; the profile directory ACL protects the file there. */
  }
}

async function must(io: ServiceIO, cmds: Cmd[], what: string): Promise<string[]> {
  const notes: string[] = [];
  for (const c of cmds) {
    const r = await io.exec(c.file, c.args);
    if (r.code !== 0) throw new Error(`${what}: ${c.file} ${c.args[0] ?? ""} failed: ${r.out.slice(0, 200)}`);
    if (r.out) notes.push(r.out.slice(0, 200));
  }
  return notes;
}

export interface InstallOptions {
  /** Also start it now. Off by default so the running peer is not duplicated. */
  start?: boolean;
}

export async function installService(
  ctx: ServiceCtx,
  env: Record<string, string | undefined>,
  io: ServiceIO,
  opts: InstallOptions = {},
): Promise<string> {
  const spec = buildSpec(ctx);
  const c = commands(ctx, spec);
  if (c.probe && (await io.exec(c.probe.file, c.probe.args)).code !== 0) {
    throw new Error("the systemd user manager is not available in this session (is this a container, or is XDG_RUNTIME_DIR unset?)");
  }
  writePrivate(envPathOf(ctx), renderEnvFile(collectServiceEnv(env, ctx.configDir)));
  writePrivate(spec.unitPath, spec.unit);
  await must(io, c.install, "install");
  let linger = "";
  if (ctx.platform === "linux" && ctx.user) {
    // Without lingering a user unit stops at logout and does not start at boot.
    const l = await io.exec("loginctl", ["enable-linger", ctx.user]);
    if (l.code !== 0) linger = " (could not enable lingering; run `loginctl enable-linger` as root so it starts without a login)";
  }
  if (opts.start === true) await must(io, c.start, "start");
  return `autostart installed as ${spec.name}${opts.start === true ? " and started" : "; it takes over at the next boot/logon"}${linger}`;
}

export interface UninstallOptions {
  /** Also stop the running service. Off by default so a remote "off" cannot cut the peer's own connection. */
  stop?: boolean;
}

export async function uninstallService(ctx: ServiceCtx, io: ServiceIO, opts: UninstallOptions = {}): Promise<string> {
  const spec = buildSpec(ctx);
  const c = commands(ctx, spec);
  const stopCmd = c.stop[0];
  if (opts.stop === true && stopCmd) await io.exec(stopCmd.file, stopCmd.args);
  await must(io, c.uninstall, "uninstall");
  rmSync(spec.unitPath, { force: true });
  if (ctx.platform === "linux") await io.exec("systemctl", ["--user", "daemon-reload"]);
  rmSync(envPathOf(ctx), { force: true });
  return `autostart removed (${spec.name})${opts.stop === true ? " and stopped" : "; a running peer keeps running until it is restarted"}`;
}

// ---- reconcile: follow the Hub's switch -----------------------------------------------------

export type ReportedState = "installed" | "removed" | "unavailable" | "error";

export interface ReconcileDeps {
  ctx: () => ServiceCtx;
  env: Record<string, string | undefined>;
  io: ServiceIO;
  log: (line: string) => void;
  report?: (state: ReportedState) => void;
  now?: () => number;
  /** How long an unchanged answer is trusted before the OS is asked again. */
  recheckMs?: number;
}

/**
 * Returns a function to call with the Hub's current `autostart` value on every poll. It touches the OS
 * only when the value changes or after `recheckMs`, and never overwrites an existing install (a plain
 * `service install` is the way to refresh the settings).
 */
export function createReconciler(d: ReconcileDeps): (want: boolean) => Promise<void> {
  const now = d.now ?? Date.now;
  const recheck = d.recheckMs ?? 10 * 60_000;
  let lastWant: boolean | undefined;
  let lastAt = 0;
  let lastReport: ReportedState | undefined;
  let busy = false;
  const say = (s: ReportedState): void => {
    if (s === lastReport) return;
    lastReport = s;
    d.report?.(s);
  };
  return async (want) => {
    if (d.env[ENV_AUTOSTART_LOCAL] === "0") return; // local opt-out (containers, dev boxes)
    if (busy) return;
    const t = now();
    if (want === lastWant && t - lastAt < recheck) return;
    busy = true;
    lastWant = want;
    lastAt = t;
    try {
      const ctx = d.ctx();
      const st = await serviceStatus(ctx, d.io);
      if (st === "unavailable") {
        if (lastReport !== "unavailable") d.log("autostart: no service manager available here; leaving it alone");
        say("unavailable");
        return;
      }
      if (want && st === "not-installed") d.log(`autostart on: ${await installService(ctx, d.env, d.io)}`);
      else if (!want && st === "installed") d.log(`autostart off: ${await uninstallService(ctx, d.io)}`);
      else if (want && st === "installed" && (await refreshService(ctx, d.io))) d.log("autostart: service definition updated (settings and the running peer untouched)");
      say(want ? "installed" : "removed");
    } catch (e) {
      d.log(`autostart: ${e instanceof Error ? e.message : "failed"}`);
      say("error");
    } finally {
      busy = false;
    }
  };
}
