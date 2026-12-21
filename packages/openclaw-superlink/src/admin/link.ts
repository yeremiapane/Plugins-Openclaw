// The link between `superlink-admin setup` and the owner plugin on the same machine.
//
// `setup` writes `owner-link.json` next to the owner key. When the OpenClaw plugin starts without any role
// configured, it finds this file and becomes the owner of that Hub by itself: no env variables to copy.
// The file holds a Hub URL and a PATH to the bearer file, never the bearer.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { PeerIdentityStore, resolveConfigDir } from "../peer/identity.js";

export const ENV_ADMIN_DIR = "SUPERLINK_ADMIN_DIR";
export const OWNER_LINK_FILE = "owner-link.json";

export interface OwnerLink {
  /** Where the owner reaches the Hub (loopback, on the admin machine). */
  hubUrl: string;
  /** Absolute path to the owner bearer file. */
  bearerFile: string;
  /** Directory holding `owner.key`. */
  configDir: string;
}

type Env = Record<string, string | undefined>;

export function defaultAdminDir(home: string = homedir()): string {
  return join(home, ".superlink-admin");
}

export function writeOwnerLink(dir: string, link: OwnerLink): string {
  const path = join(dir, OWNER_LINK_FILE);
  writeFileSync(path, `${JSON.stringify(link, null, 2)}\n`, { mode: 0o600 });
  return path;
}

/** https for any host; plain http only for a loopback Hub. */
function acceptableHubUrl(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

/** The link in `dir`, or undefined when it is missing or malformed (fail closed: no guessing). */
export function readOwnerLink(dir: string): OwnerLink | undefined {
  const path = join(dir, OWNER_LINK_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const { hubUrl, bearerFile, configDir } = raw;
    if (typeof hubUrl !== "string" || typeof bearerFile !== "string" || typeof configDir !== "string") return undefined;
    // Plain http is only acceptable to a loopback Hub; anything else must be https.
    if (!acceptableHubUrl(hubUrl) ||!isAbsolute(bearerFile) || !isAbsolute(configDir)) return undefined;
    return { hubUrl, bearerFile, configDir };
  } catch {
    return undefined;
  }
}

export interface ApplyLinkOptions {
  home?: string;
}

/**
 * Fill the owner settings from the admin link. Explicit settings always win, and a machine that is (or is
 * configured as) a peer is never turned into an owner. Returns the same env object.
 */
export function applyOwnerLink<T extends Env>(env: T, opts: ApplyLinkOptions = {}): T {
  const e = env as Env;
  const role = e["SUPERLINK_ROLE"];
  if (role === "peer") return env;
  if (role === undefined || role === "") {
    if (new PeerIdentityStore(resolveConfigDir({ env })).hasKey()) return env;
  } else if (role !== "owner") {
    return env;
  }
  const link = readOwnerLink(e[ENV_ADMIN_DIR] || defaultAdminDir(opts.home));
  if (link === undefined) return env;
  const fill = (key: string, value: string): void => {
    if (e[key] === undefined || e[key] === "") e[key] = value;
  };
  fill("SUPERLINK_ROLE", "owner");
  fill("SUPERLINK_HUB_URL", link.hubUrl);
  fill("SUPERLINK_CONFIG_DIR", link.configDir);
  // An explicit bearer wins over the file.
  if (e["SUPERLINK_OWNER_BEARER"] === undefined || e["SUPERLINK_OWNER_BEARER"] === "") fill("SUPERLINK_OWNER_BEARER_FILE", link.bearerFile);
  return env;
}
