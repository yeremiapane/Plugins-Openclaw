#!/usr/bin/env node
// `superlink`: the one command for both roles.
//
//   superlink setup admin [...]      Hub + dashboard + owner on this machine (see admin/cli.ts)
//   superlink join <sl1-code> [...]  pair this machine as a peer and keep it running
//   superlink status | leave | service <install|uninstall|status> | run
//
// The existing superlink-peer / superlink-admin commands stay; this only routes to them.

import { main as adminMain } from "./admin/cli.js";
import { main as peerMain, parseFlags, startRunInBackground } from "./peer/cli.js";
import { defaultExec } from "./peer/autostart.js";
import { createTerminalPrompter } from "./wizard/prompt.js";
import { runInstall } from "./wizard/install.js";
import { resolveA2aBearer } from "./peer/run-config.js";
import { resolveA2aBaseUrl } from "./peer/a2a-adapter.js";
import { isMainModule } from "./shared/main-module.js";
import { packageVersion } from "./shared/version.js";

export interface RouterDeps {
  /** The guided installer (questions in the terminal). */
  install: (argv: string[]) => Promise<number>;
  admin: (argv: string[]) => Promise<number>;
  peer: (argv: string[]) => Promise<number>;
  out: (line: string) => void;
  err: (line: string) => void;
  env: Record<string, string | undefined>;
  version: () => string;
}

const USAGE = [
  "usage:",
  "  superlink install [--role admin|peer]     guided setup: asks what it needs, generates the rest",
  "  superlink setup admin [--pg-url URL] [--public-url https://HOST] [--dir DIR] [--no-service]",
  "  superlink join <sl1-code> [--a2a-url URL] [--no-service]    pairs, then links the local OpenClaw/Hermes by itself",
  "  superlink link [--a2a-url URL]            link an already paired peer to its local agent",
  "  superlink manage [on|off|status] [--agents]   let the dashboard admin change this machine's agent settings and skills (asked once at join; default off)",
  "  superlink status | leave | run | service <install|uninstall|status>",
  "  superlink links | ask <peerId> \"question\" [--attach FILE] [--wait S] | answer | clarify <conversationId> \"reply\"    talk to peers the admin linked to this one",
  "  superlink version",
].join("\n");

/** Flags that take no value, so the code is never mistaken for one. */
const BOOLEAN_FLAGS = new Set(["no-service"]);

/** The invite code: the first bare argument after `join`, skipping the values of value-taking flags. */
function inviteCode(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) return a;
    if (!a.includes("=") && !BOOLEAN_FLAGS.has(a.slice(2))) i++;
  }
  return undefined;
}

async function join(args: readonly string[], d: RouterDeps): Promise<number> {
  const code = inviteCode(args);
  if (code === undefined) {
    d.err("join needs the invite code from the dashboard: superlink join <code>");
    return 2;
  }
  const flags = parseFlags(args);
  const a2aUrl = flags["a2a-url"] || undefined;
  if (a2aUrl !== undefined) d.env["SUPERLINK_A2A_URL"] = a2aUrl;

  // `join` itself now finds the local agent (OpenClaw / Hermes), creates or reads its token and saves both, so the
  // answer to "can this peer answer yet?" is only known after it ran. Unless asked not to, the service is installed
  // here, so the join must not also start a second background copy.
  const wantService = !("no-service" in flags);
  if (wantService) d.env["SUPERLINK_NO_AUTORUN"] = "1";

  const joined = await d.peer(["join", code]);
  if (joined !== 0) return joined;

  if (!wantService) return 0;
  const ready = Boolean(resolveA2aBaseUrl({ env: d.env })) && Boolean(resolveA2aBearer({ env: d.env }));
  if (ready) return d.peer(["service", "install", "--start"]);
  return 0; // the reason was already printed by join
}

export async function route(argv: readonly string[], d: RouterDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "install":
      return d.install(rest);
    case "setup":
      if (rest[0] === "admin") return d.admin(["setup", ...rest.slice(1)]);
      d.err(USAGE);
      return 2;
    case "join":
      return join(rest, d);
    case "link":
    case "manage":
    case "status":
    case "leave":
    case "run":
    case "service":
    case "links":
    case "ask":
    case "answer":
    case "clarify":
      return d.peer([cmd, ...rest]);
    case "version":
    case "--version":
      d.out(d.version());
      return 0;
    default:
      d.err(USAGE);
      return cmd === undefined || cmd === "help" || cmd === "--help" ? 0 : 2;
  }
}

async function probeAgent(url: string): Promise<boolean> {
  try {
    await fetch(`${url.replace(/\/+$/, "")}/.well-known/agent-card.json`, { signal: AbortSignal.timeout(2500) });
    return true; // any reply, even a refusal, means something is listening
  } catch {
    return false;
  }
}

function realInstall(argv: string[]): Promise<number> {
  return runInstall(argv, {
    p: createTerminalPrompter(),
    admin: adminMain,
    peer: (a, io) => peerMain(a, {}, io),
    startBackground: () => startRunInBackground((l) => void process.stdout.write(`${l}\n`), (l) => void process.stderr.write(`${l}\n`)),
    env: process.env,
    interactive: process.stdout.isTTY === true,
    probeAgent,
    exec: defaultExec,
  });
}

export function main(argv: readonly string[]): Promise<number> {
  return route(argv, {
    install: realInstall,
    admin: adminMain,
    peer: (a) => peerMain(a),
    out: (l) => void process.stdout.write(`${l}\n`),
    err: (l) => void process.stderr.write(`${l}\n`),
    env: process.env,
    version: packageVersion,
  });
}

if (isMainModule(import.meta.url, process.argv[1])) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
