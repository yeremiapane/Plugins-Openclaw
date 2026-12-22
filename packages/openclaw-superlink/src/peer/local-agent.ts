// Links a freshly joined peer to the AI agent on the same machine, so `join <KODE>` is the only step.
//
// The Hub address already travels inside the invite code (and is pinned at join). What was missing was the
// other end: the local agent's A2A URL and the token it requires. This finds the agent, creates or picks up the
// token, and saves both in the peer folder (0600), where every peer command and the running Gateway read them.
// The token is never printed, logged or put on the Hub.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ENV_A2A_BASE_URL, resolveA2aBaseUrl } from "./a2a-adapter.js";
import { ENV_A2A_BEARER, resolveA2aBearer } from "./run-config.js";
import { AGENT_ENV_FILE, defaultExec, parseEnvFile, saveAgentEnv, type ExecFn } from "./autostart.js";
import { randomToken } from "../wizard/random.js";

type Env = Record<string, string | undefined>;

export type LocalAgentKind = "openclaw" | "hermes";

/** Where each supported agent listens for A2A on its own machine. */
export const LOCAL_AGENT_URLS: Record<LocalAgentKind, string> = {
  openclaw: "http://127.0.0.1:18789",
  hermes: "http://127.0.0.1:9900",
};

/** The peer name this machine's SuperLink uses inside OpenClaw's `channels.a2a.peers`. */
export const OPENCLAW_PEER_NAME = "superlink";
/** How Hermes names the A2A bearer in its own container environment. */
export const ENV_HERMES_BEARER = "A2A_BEARER_TOKEN";
export const ENV_OPENCLAW_CMD = "SUPERLINK_OPENCLAW_CMD";
const ENV_RUNTIME = "SUPERLINK_RUNTIME";

export interface LocalAgentIO {
  env: Env;
  configDir: string;
  /** Does anything answer at this URL? Any HTTP reply counts, even a refusal. */
  probe?: (url: string) => Promise<boolean>;
  exec?: ExecFn;
  newToken?: () => string;
}

export type LocalAgentOutcome =
  | { ready: true; url: string; kind: LocalAgentKind | undefined; how: "configured" | "registered" | "adopted"; saved: boolean }
  | { ready: false; reason: string };

export async function probeHttp(url: string): Promise<boolean> {
  try {
    await fetch(`${url.replace(/\/+$/, "")}/.well-known/agent-card.json`, { signal: AbortSignal.timeout(2500) });
    return true;
  } catch {
    return false;
  }
}

function kindFromUrl(url: string): LocalAgentKind | undefined {
  try {
    const port = new URL(url).port;
    if (port === "18789") return "openclaw";
    if (port === "9900") return "hermes";
  } catch {
    /* not a URL: no guess */
  }
  return undefined;
}

function splitCommand(cmd: string): [string, string[]] {
  const parts = cmd.trim().split(/\s+/);
  return [parts[0] || "openclaw", parts.slice(1)];
}

/**
 * Where this machine's OpenClaw keeps its settings file and the shared skills folder. Reading them lets the dashboard
 * show the agents defined there and its Configuration page answer; changing anything still needs the owner's consent
 * (see `superlink manage`).
 */
export function runtimeDefaults(
  env: Env,
  exists: (p: string) => boolean = existsSync,
): { configFile?: string; skillsDir: string } | undefined {
  const rt = env[ENV_RUNTIME];
  if (rt === "openclaw") {
    const state = env["OPENCLAW_STATE_DIR"] || join(homedir(), ".openclaw");
    const file = env["OPENCLAW_CONFIG_PATH"] || join(state, "openclaw.json");
    return { ...(exists(file) ? { configFile: file } : {}), skillsDir: join(state, "skills") };
  }
  if (rt === "hermes") {
    const home = env["HERMES_HOME"] || join(homedir(), ".hermes");
    const file = join(home, "config.yaml");
    return { ...(exists(file) ? { configFile: file } : {}), skillsDir: join(home, "skills") };
  }
  return undefined; // claude / codex: their skills are found by the host inventory (SUPERLINK_HOST_INVENTORY=1)
}

/** Fills in where this machine's agent keeps its settings and skills, unless the operator already said. Idempotent. */
export function applyRuntimeDefaults(env: Env): void {
  const d = runtimeDefaults(env);
  if (d === undefined) return;
  if (!env["SUPERLINK_CONFIG_FILE"] && d.configFile) env["SUPERLINK_CONFIG_FILE"] = d.configFile;
  if (!env["SUPERLINK_SKILLS_DIR"]) env["SUPERLINK_SKILLS_DIR"] = d.skillsDir;
}

/** Settings already saved for this peer (empty when the file does not exist). */
function readSaved(configDir: string): Record<string, string> {
  const path = join(configDir, AGENT_ENV_FILE);
  if (!existsSync(path)) return {};
  try {
    return parseEnvFile(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Keeps a running process in step with the saved local-agent settings. A value the operator set in the real
 * environment always wins; a value this function itself loaded earlier is refreshed, so a re-join that creates
 * a new token takes effect without restarting the Gateway.
 */
export function syncAgentEnv(env: Env, configDir: string, owned: Set<string>): void {
  for (const [k, v] of Object.entries(readSaved(configDir))) {
    if (env[k] === undefined || env[k] === "" || owned.has(k)) {
      env[k] = v;
      owned.add(k);
    }
  }
}

/** A short fingerprint of the local-agent settings, so a change reconnects the peer. Never the token itself. */
export function agentSignature(env: Env): string {
  const bearer = env[ENV_A2A_BEARER] ?? "";
  return `${env[ENV_A2A_BASE_URL] ?? ""}|${createHash("sha256").update(bearer).digest("hex").slice(0, 12)}`;
}

/** Registers a new token for SuperLink in OpenClaw (`channels.a2a`) and returns it, or says why it could not. */
async function registerWithOpenClaw(io: LocalAgentIO, exec: ExecFn): Promise<{ token: string } | { error: string }> {
  const [bin, pre] = splitCommand(io.env[ENV_OPENCLAW_CMD] ?? "openclaw");
  if ((await exec(bin, [...pre, "--version"])).code !== 0) {
    return { error: `the \`${bin}\` command was not found here, so OpenClaw could not be set up automatically` };
  }
  const token = (io.newToken ?? randomToken)();
  const steps: string[][] = [
    ["config", "set", "channels.a2a.enabled", "true"],
    ["config", "set", `channels.a2a.peers.${OPENCLAW_PEER_NAME}.token`, token],
  ];
  for (const s of steps) {
    const r = await exec(bin, [...pre, ...s]);
    if (r.code !== 0) {
      const detail = r.out.split(token).join("***").slice(0, 160);
      return { error: `OpenClaw refused the setting (${s.slice(0, 3).join(" ")}): ${detail}` };
    }
  }
  return { token };
}

/**
 * Makes the peer able to answer. Order of preference: what the operator already configured (environment or the saved
 * file); else detect the agent on this machine (OpenClaw 18789, Hermes 9900) and take or create its token.
 */
export async function provisionLocalAgent(io: LocalAgentIO): Promise<LocalAgentOutcome> {
  const env = io.env;
  const probe = io.probe ?? probeHttp;
  const exec = io.exec ?? defaultExec;

  for (const [k, v] of Object.entries(readSaved(io.configDir))) if (env[k] === undefined || env[k] === "") env[k] = v;
  let url = resolveA2aBaseUrl({ env });
  let bearer = resolveA2aBearer({ env });
  if (url && bearer) return { ready: true, url, kind: kindFromUrl(url), how: "configured", saved: false };

  const hint = env[ENV_RUNTIME];
  let kind: LocalAgentKind | undefined = hint === "openclaw" || hint === "hermes" ? hint : undefined;
  if (!url) {
    const order: LocalAgentKind[] = hint === "hermes" ? ["hermes", "openclaw"] : ["openclaw", "hermes"];
    for (const k of order) {
      if (await probe(LOCAL_AGENT_URLS[k])) {
        url = LOCAL_AGENT_URLS[k];
        kind = hint === "openclaw" || hint === "hermes" ? hint : k;
        break;
      }
    }
    if (!url && kind) url = LOCAL_AGENT_URLS[kind]; // the operator named the agent; it may still be starting
  } else {
    kind = kind ?? kindFromUrl(url);
  }
  if (!url) {
    return { ready: false, reason: `no AI agent answered on this machine (looked for OpenClaw on ${LOCAL_AGENT_URLS.openclaw} and Hermes on ${LOCAL_AGENT_URLS.hermes}). Start it, or give its address with --a2a-url / ${ENV_A2A_BASE_URL}, then run: superlink join <KODE> again` };
  }

  let how: "registered" | "adopted" = "adopted";
  if (!bearer) {
    if (kind === "openclaw") {
      const r = await registerWithOpenClaw(io, exec);
      if ("error" in r) return { ready: false, reason: `${r.error}. Set ${ENV_A2A_BEARER} to the token OpenClaw expects, then run: superlink service install --start` };
      bearer = r.token;
      how = "registered";
    } else if (env[ENV_HERMES_BEARER]) {
      bearer = env[ENV_HERMES_BEARER];
    } else {
      return { ready: false, reason: `the agent at ${url} needs a token this peer cannot create. Set ${ENV_A2A_BEARER} (for Hermes: its ${ENV_HERMES_BEARER}), then run: superlink service install --start` };
    }
  }

  const known = readSaved(io.configDir);
  try {
    saveAgentEnv(io.configDir, {
      ...known,
      [ENV_A2A_BASE_URL]: url,
      [ENV_A2A_BEARER]: bearer!,
      ...(kind !== undefined && !env[ENV_RUNTIME] && !known[ENV_RUNTIME] ? { [ENV_RUNTIME]: kind } : {}),
    });
  } catch {
    return { ready: false, reason: "the local agent settings could not be saved in the peer folder" };
  }
  env[ENV_A2A_BASE_URL] = url;
  env[ENV_A2A_BEARER] = bearer!;
  if (kind !== undefined && !env[ENV_RUNTIME]) env[ENV_RUNTIME] = kind;
  return { ready: true, url, kind, how, saved: true };
}
