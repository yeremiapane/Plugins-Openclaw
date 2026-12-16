// A private PostgreSQL instance for the admin node: loopback only, scram-sha-256, random password, owned by this user.
// Needs the PostgreSQL server binaries (initdb, postgres, psql) installed; it does not install PostgreSQL itself.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { SetupError, mkdirPrivate } from "./setup.js";

export interface PgTools {
  initdb: string;
  postgres: string;
  psql: string;
}

function onPath(name: string, platform: NodeJS.Platform): string | undefined {
  const r = spawnSync(platform === "win32" ? "where" : "which", [name], { encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0]?.trim() || undefined : undefined;
}

function candidateDirs(platform: NodeJS.Platform): string[] {
  const out: string[] = [];
  const scan = (root: string, sub = "bin"): void => {
    if (!existsSync(root)) return;
    for (const v of readdirSync(root).sort().reverse()) out.push(join(root, v, sub));
  };
  if (platform === "win32") scan(join(process.env["ProgramFiles"] ?? "C:\\Program Files", "PostgreSQL"));
  else if (platform === "darwin") {
    scan("/opt/homebrew/opt", "bin");
    scan("/usr/local/opt", "bin");
    scan("/Applications/Postgres.app/Contents/Versions", "bin");
  } else scan("/usr/lib/postgresql");
  return out.filter((d) => /postgres|\d/.test(d));
}

export function findPgTools(platform: NodeJS.Platform = process.platform): PgTools | undefined {
  const ext = platform === "win32" ? ".exe" : "";
  const find = (n: string): string | undefined => onPath(n, platform) ?? candidateDirs(platform).map((d) => join(d, n + ext)).find((p) => existsSync(p));
  const initdb = find("initdb");
  const postgres = find("postgres");
  const psql = find("psql");
  return initdb && postgres && psql ? { initdb, postgres, psql } : undefined;
}

export interface PrivatePg {
  url: string;
  tools: PgTools;
  dataDir: string;
  port: number;
}

function lockDir(path: string, platform: NodeJS.Platform): void {
  if (platform !== "win32") return;
  // Windows ignores POSIX modes: restrict to this user, inheritable so postgres can create files inside.
  spawnSync("icacls", [path, "/inheritance:r", "/grant:r", `${userInfo().username}:(OI)(CI)(F)`], { windowsHide: true });
}

/** Run a postgres process that outlives us. stdio is ignored: a child sharing our pipes would hang the caller. */
function startDetached(tools: PgTools, dataDir: string, port: number): void {
  const log = openSync(join(dataDir, "..", "postgres.log"), "a", 0o600);
  try {
    spawn(tools.postgres, pgArgs(dataDir, port), { detached: true, stdio: ["ignore", log, log], windowsHide: true }).unref();
  } finally {
    closeSync(log);
  }
}

export const pgArgs = (dataDir: string, port: number, platform: NodeJS.Platform = process.platform): string[] => [
  "-D", dataDir, "-p", String(port),
  "-c", "listen_addresses=127.0.0.1",
  "-c", "password_encryption=scram-sha-256",
  // Distro defaults put the unix socket in /var/run/postgresql, which a normal user cannot write.
  ...(platform === "win32" ? [] : ["-c", `unix_socket_directories=${dataDir}`]),
];

async function waitPort(port: number, ms: number): Promise<boolean> {
  const net = await import("node:net");
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise<boolean>((res) => {
      const s = net.connect(port, "127.0.0.1", () => (s.destroy(), res(true)));
      s.on("error", () => res(false));
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

export async function createPrivatePostgres(dir: string, port: number, platform: NodeJS.Platform = process.platform): Promise<PrivatePg> {
  const tools = findPgTools(platform);
  if (!tools) {
    throw new SetupError("PostgreSQL 14+ server tools (initdb, postgres, psql) were not found. Install PostgreSQL, or pass --pg-url to use a database you already have.");
  }
  const dataDir = join(dir, "pgdata");
  if (existsSync(dataDir)) throw new SetupError(`${dataDir} already exists; refusing to reuse it`);
  mkdirPrivate(dir, platform);
  mkdirSync(dataDir, { recursive: true });
  lockDir(dataDir, platform);
  const password = randomBytes(24).toString("base64url");
  const pwfile = join(dir, ".pgpw");
  writeFileSync(pwfile, password, { mode: 0o600 });
  try {
    const r = spawnSync(tools.initdb, ["-D", dataDir, "-U", "superlink", "-A", "scram-sha-256", `--pwfile=${pwfile}`, "-E", "UTF8"], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new SetupError(`initdb failed: ${String(r.stderr).slice(0, 200)}`);
  } finally {
    rmSync(pwfile, { force: true });
  }
  startDetached(tools, dataDir, port);
  if (!(await waitPort(port, 60_000))) throw new SetupError("the private PostgreSQL did not start within 60s");
  // The port opens before the server accepts logins ("starting up"): retry for a while.
  let err = "";
  for (let i = 0; i < 30; i++) {
    const mk = spawnSync(tools.psql, ["-h", "127.0.0.1", "-p", String(port), "-U", "superlink", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", "CREATE DATABASE superlink"], {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, PGPASSWORD: password },
    });
    if (mk.status === 0) return { url: `postgres://superlink:${password}@127.0.0.1:${port}/superlink?sslmode=disable`, tools, dataDir, port };
    err = String(mk.stderr);
    if (!/starting up|shutting down|could not connect/i.test(err)) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new SetupError(`creating the database failed: ${err.slice(0, 200)}`);
}

/** Stop (and optionally delete) a private instance we started, used when a later setup step fails. */
export function stopPrivatePostgres(pg: PrivatePg, platform: NodeJS.Platform = process.platform): void {
  const ctl = join(pg.tools.postgres.replace(/postgres(\.exe)?$/, ""), platform === "win32" ? "pg_ctl.exe" : "pg_ctl");
  spawnSync(existsSync(ctl) ? ctl : "pg_ctl", ["stop", "-D", pg.dataDir, "-m", "fast"], { windowsHide: true });
}
