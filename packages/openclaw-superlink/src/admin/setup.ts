// `superlink-admin setup`: one command that turns this machine into a SuperLink admin node.
//
// Secrets are generated in memory and written 0600 from creation; nothing secret is printed. The Hub and the
// dashboard bind to loopback only and talk over mutual TLS with a CA whose key is discarded after issuing.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, openSync, closeSync, writeSync, writeFileSync, readFileSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { loadOrCreateOwnerIdentity, ownerKeyPath } from "../owner/identity.js";
import { writeOwnerLink } from "./link.js";

export interface SetupOptions {
  dir: string;
  /** Directory holding `superlink-hub` and `superlink-dashboard` (with .exe on Windows). */
  binDir: string;
  databaseUrl: string;
  /** Dashboard admin password, at least 12 characters. */
  password: string;
  adminUser?: string;
  hubPublicUrl?: string;
  hubPort?: number;
  adminPort?: number;
  dashPort?: number;
  platform?: NodeJS.Platform;
}

export interface SetupResult {
  dir: string;
  dashboardUrl: string;
  ownerFingerprint: string;
  files: string[];
}

export class SetupError extends Error {}

const exe = (platform: NodeJS.Platform, name: string): string => (platform === "win32" ? `${name}.exe` : name);

/** Windows ignores POSIX modes and a mode argument there can leave a directory with an empty ACL, so pass one only elsewhere. */
export function mkdirPrivate(path: string, platform: NodeJS.Platform = process.platform): void {
  mkdirSync(path, platform === "win32" ? { recursive: true } : { recursive: true, mode: 0o700 });
}

/** Create a file readable only by its owner from the first byte; never overwrites. */
export function writeSecretFile(path: string, data: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows: POSIX modes do not apply; the per-user profile ACL is the protection there. */
  }
}

export function renderEnv(vars: Record<string, string>): string {
  for (const [k, v] of Object.entries(vars)) {
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(v) || /[\u0000-\u001f]/.test(k)) throw new SetupError(`${k} contains control characters`);
  }
  return `${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n")}\n`;
}

export function validateOptions(o: SetupOptions): void {
  if (o.password.length < 12) throw new SetupError("the dashboard password must be at least 12 characters");
  if (!/^postgres(ql)?:\/\//.test(o.databaseUrl)) throw new SetupError("--pg-url must be a postgres:// URL");
  if (o.hubPublicUrl !== undefined && !/^https:\/\/[^/\s]+/.test(o.hubPublicUrl)) throw new SetupError("--public-url must be an https:// URL");
  if (typeof process.getuid === "function" && process.getuid() === 0) throw new SetupError("refusing to run as root: run as the normal user that will own the services");
}

function run(file: string, args: string[], input?: string): string {
  const r = spawnSync(file, args, { input, encoding: "utf8", windowsHide: true });
  if (r.error || r.status !== 0) throw new SetupError(`${file} ${args[0] ?? ""} failed${r.stderr ? `: ${String(r.stderr).trim().slice(0, 200)}` : ""}`);
  return String(r.stdout);
}

export function setupAdmin(o: SetupOptions): SetupResult {
  validateOptions(o);
  const platform = o.platform ?? process.platform;
  const hubBin = join(o.binDir, exe(platform, "superlink-hub"));
  const dashBin = join(o.binDir, exe(platform, "superlink-dashboard"));
  for (const b of [hubBin, dashBin]) if (!existsSync(b)) throw new SetupError(`missing binary: ${b}`);
  if (existsSync(join(o.dir, "hub.env"))) throw new SetupError(`${o.dir} is already set up (hub.env exists); remove it or pick another --dir`);
  if (existsSync(join(o.dir, "peer"))) throw new SetupError("this machine is already a peer; use a separate user or machine for the admin node");

  mkdirPrivate(o.dir, platform);
  const bin = join(o.dir, "bin");
  mkdirPrivate(bin, platform);
  const hubInstalled = join(bin, exe(platform, "superlink-hub"));
  const dashInstalled = join(bin, exe(platform, "superlink-dashboard"));
  copyFileSync(hubBin, hubInstalled);
  copyFileSync(dashBin, dashInstalled);
  if (platform !== "win32") {
    chmodSync(hubInstalled, 0o755);
    chmodSync(dashInstalled, 0o755);
  }

  const identity = loadOrCreateOwnerIdentity(ownerKeyPath(o.dir));
  const pki = join(o.dir, "pki");
  run(dashInstalled, ["pki", pki]);
  const signKey = join(o.dir, "dash-sign.key");
  const dashPub = /HUB_DASHBOARD_PUBLIC_KEY=(\S+)/.exec(run(dashInstalled, ["genkey", signKey]))?.[1];
  if (!dashPub) throw new SetupError("could not create the dashboard signing key");
  const passwordHash = run(dashInstalled, ["hashpw"], `${o.password}\n`).trim();

  const ownerToken = randomBytes(32).toString("hex");
  const tokenFile = join(o.dir, "owner-token");
  writeSecretFile(tokenFile, `${ownerToken}\n`);

  const hubPort = o.hubPort ?? 8080;
  const adminPort = o.adminPort ?? 9443;
  const dashPort = o.dashPort ?? 8088;
  const hubEnv = join(o.dir, "hub.env");
  writeSecretFile(
    hubEnv,
    renderEnv({
      DATABASE_URL: o.databaseUrl,
      HUB_BIND_ADDR: `127.0.0.1:${hubPort}`,
      HUB_PUBLIC_URL: o.hubPublicUrl ?? `http://localhost:${hubPort}`,
      HUB_OWNER_ID: "owner",
      HUB_OWNER_API_TOKEN_SHA256: createHash("sha256").update(ownerToken).digest("hex"),
      HUB_OWNER_GRANT_SECRET: randomBytes(48).toString("base64"),
      HUB_OWNER_PUBLIC_KEY: identity.publicKeyBase64Url(),
      HUB_ATTACHMENT_STORAGE_DIR: join(o.dir, "data", "attachments"),
      HUB_ADMIN_BIND_ADDR: `127.0.0.1:${adminPort}`,
      HUB_ADMIN_TLS_CERT_FILE: join(pki, "server.pem"),
      HUB_ADMIN_TLS_KEY_FILE: join(pki, "server.key"),
      HUB_ADMIN_TLS_CLIENT_CA_FILE: join(pki, "ca.pem"),
      HUB_ADMIN_ALLOWED_CIDRS: "127.0.0.0/8,::1/128",
      HUB_DASHBOARD_PUBLIC_KEY: dashPub,
      HUB_PUBLIC_OWNER_ROUTES: "true",
    }),
  );
  const dashEnv = join(o.dir, "dashboard.env");
  writeSecretFile(
    dashEnv,
    renderEnv({
      DASH_BIND_ADDR: `127.0.0.1:${dashPort}`,
      DASH_HUB_URL: `https://localhost:${adminPort}`,
      DASH_HUB_TOKEN_FILE: tokenFile,
      DASH_HUB_CA_FILE: join(pki, "ca.pem"),
      DASH_HUB_CLIENT_CERT_FILE: join(pki, "client.pem"),
      DASH_HUB_CLIENT_KEY_FILE: join(pki, "client.key"),
      DASH_SIGN_KEY_FILE: signKey,
      DASH_PASSWORD_HASH: passwordHash,
      DASH_ADMIN_USER: o.adminUser ?? "admin",
      DASH_USERS_FILE: join(o.dir, "dashboard-users.json"),
    }),
  );
  // Lets the OpenClaw plugin on this machine become the owner without any env variables (see admin/link.ts).
  const ownerLink = writeOwnerLink(o.dir, { hubUrl: `http://127.0.0.1:${hubPort}`, bearerFile: resolve(tokenFile), configDir: resolve(o.dir) });
  return {
    dir: o.dir,
    dashboardUrl: `http://localhost:${dashPort}`,
    ownerFingerprint: identity.fingerprint,
    files: [hubEnv, dashEnv, tokenFile, signKey, join(pki, "ca.pem"), ownerLink],
  };
}

// ---- services ---------------------------------------------------------------------------------

export interface ServiceFile {
  path: string;
  content: string;
}

/** Launcher + unit definitions for one process (`hub` or `dashboard`) that reads its env file at start. */
export function serviceDefinition(
  platform: NodeJS.Platform,
  home: string,
  dir: string,
  name: "hub" | "dashboard" | "postgres",
  run?: { binary: string; args: string[] },
): { files: ServiceFile[]; install: [string, string[]][]; start: [string, string[]][] } {
  const binary = run?.binary ?? join(dir, "bin", exe(platform, name === "hub" ? "superlink-hub" : "superlink-dashboard"));
  const args = run?.args ?? [];
  const envFile = join(dir, name === "hub" ? "hub.env" : "dashboard.env");
  const unit = `superlink-${name}`;
  if (platform === "win32") {
    const launcher = join(dir, `run-${name}.ps1`);
    const ps = (s: string): string => `'${s.replace(/'/g, "''")}'`;
    const loadEnv = run ? [] : [`foreach ($l in Get-Content -LiteralPath ${ps(envFile)}) { if ($l -match '^([A-Z0-9_]+)=(.*)$') { [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process') } }`];
    const argList = args.length ? ` -ArgumentList ${ps(args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" "))}` : "";
    const script = [
      ...loadEnv,
      // Restart loop: the services start in parallel at logon, so the Hub may need to retry until PostgreSQL is up.
      // Start-Process, not `& exe *>>`: Windows PowerShell 5.1 turns native stderr into terminating errors.
      `while ($true) {`,
      `  $p = Start-Process -FilePath ${ps(binary)}${argList} -NoNewWindow -Wait -PassThru -RedirectStandardOutput ${ps(join(dir, `${name}.log`))} -RedirectStandardError ${ps(join(dir, `${name}.err.log`))}`,
      `  Start-Sleep -Seconds 5`,
      `}`,
      ``,
    ].join("\r\n");
    return {
      files: [{ path: launcher, content: script }],
      // HKCU Run key: starts at the user's logon and needs no elevation (schtasks /SC ONLOGON is refused for a normal user).
      install: [["reg", ["add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", unit, "/t", "REG_SZ", "/d", `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${launcher}"`, "/f"]]],
      start: [["powershell.exe", ["-NoProfile", "-Command", `Start-Process -WindowStyle Hidden -FilePath powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${launcher.replace(/'/g, "''")}'`]]],
    };
  }
  const q = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
  if (platform === "darwin") {
    const label = `io.superlink.${name}`;
    const wrapper = join(dir, `run-${name}.sh`);
    const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return {
      files: [
        { path: wrapper, content: `#!/bin/sh\n${run ? "" : `while IFS= read -r l; do case "$l" in [A-Z]*=*) export "$l" ;; esac; done < '${envFile.replace(/'/g, "'\\''")}'\n`}exec ${[binary, ...args].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ")}\n` },
        {
          path: join(home, "Library", "LaunchAgents", `${label}.plist`),
          content: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${label}</string>\n<key>ProgramArguments</key><array><string>/bin/sh</string><string>${esc(wrapper)}</string></array>\n<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>\n<key>StandardOutPath</key><string>${esc(join(dir, `${name}.log`))}</string><key>StandardErrorPath</key><string>${esc(join(dir, `${name}.log`))}</string>\n</dict></plist>\n`,
        },
      ],
      install: [],
      start: [["launchctl", ["load", "-w", join(home, "Library", "LaunchAgents", `${label}.plist`)]]],
    };
  }
  return {
    files: [
      {
        path: join(home, ".config", "systemd", "user", `${unit}.service`),
        content: `[Unit]\nDescription=SuperLink ${name}\nAfter=network-online.target\n\n[Service]\n${run ? "" : `EnvironmentFile=${envFile}\n`}ExecStart=${[binary, ...args].map(q).join(" ")}\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`,
      },
    ],
    install: [
      ["systemctl", ["--user", "daemon-reload"]],
      ["systemctl", ["--user", "enable", `${unit}.service`]],
    ],
    start: [["systemctl", ["--user", "start", `${unit}.service`]]],
  };
}

export function registerServices(
  dir: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
  start = true,
  pg?: { binary: string; args: string[] },
): string[] {
  const notes: string[] = [];
  for (const name of [...(pg ? (["postgres"] as const) : []), "hub", "dashboard"] as const) {
    const d = serviceDefinition(platform, home, dir, name, name === "postgres" ? pg : undefined);
    for (const f of d.files) {
      mkdirSync(join(f.path, ".."), { recursive: true });
      writeFileSync(f.path, f.content, platform === "win32" ? {} : { mode: 0o700 });
    }
    for (const [file, args] of [...d.install, ...(start ? d.start : [])]) run(file, args);
    notes.push(`superlink-${name} registered${start ? " and started" : ""}`);
  }
  if (platform === "linux") spawnSync("loginctl", ["enable-linger"], { windowsHide: true });
  return notes;
}

export function readFileIfExists(p: string): string | undefined {
  return existsSync(p) ? readFileSync(p, "utf8") : undefined;
}
