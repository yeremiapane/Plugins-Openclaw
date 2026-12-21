// `superlink install`: asks what it needs, makes up everything that can be random, and does the rest.
// Nobody edits an .env file: answers go to 0600 files or to the process that needs them.

import { join } from "node:path";
import { homedir } from "node:os";
import { resolveConfigDir } from "../peer/identity.js";
import { decodeInviteCode } from "../peer/invite-code.js";
import { saveAgentEnv } from "../peer/autostart.js";
import type { ConfirmFn, DisplayFn } from "../peer/join.js";
import { writeSecretFile } from "../admin/setup.js";
import { randomPassword, randomToken } from "./random.js";
import type { Prompter } from "./prompt.js";

export interface ExecResult {
  code: number;
  out: string;
}

export interface InstallDeps {
  p: Prompter;
  admin: (argv: string[]) => Promise<number>;
  peer: (argv: string[], io?: { confirm?: ConfirmFn; display?: DisplayFn }) => Promise<number>;
  /** Start the peer connection in the background without an OS service (containers, no systemd). */
  startBackground: () => void;
  env: Record<string, string | undefined>;
  /** True when the user can see the screen as the installer runs; only then is a generated password shown. */
  interactive: boolean;
  home?: string;
  /** Does anything answer at this URL? Any HTTP reply counts, even a refusal. */
  probeAgent: (url: string) => Promise<boolean>;
  exec: (file: string, args: string[]) => Promise<ExecResult>;
}

const WIZARD_FLAGS = new Set(["--role", "--openclaw-cmd"]);
const OPENCLAW_A2A_URL = "http://127.0.0.1:18789";
/** The peer name this machine's SuperLink uses inside OpenClaw's `channels.a2a.peers`. */
const OPENCLAW_PEER_NAME = "superlink";

function flag(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Everything that is not an installer-only flag goes straight to `setup`. */
function passthrough(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (WIZARD_FLAGS.has(a)) {
      i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

const httpUrl = (v: string): string | undefined => (/^https?:\/\/[^\s/]+\S*$/.test(v) ? undefined : "enter a full URL such as http://127.0.0.1:18789");
const httpsUrl = (v: string): string | undefined => (v === "" || /^https:\/\/[^\s/]+\S*$/.test(v) ? undefined : "other machines need an https:// address (or leave it empty)");

export async function runInstall(argv: readonly string[], d: InstallDeps): Promise<number> {
  const { p } = d;
  try {
    p.say("SuperLink installer. You will not have to edit any .env file: answers are saved for you,");
    p.say("and anything that can be random (passwords, tokens) is generated.\n");
    const roleFlag = flag(argv, "--role");
    if (roleFlag !== undefined && roleFlag !== "admin" && roleFlag !== "peer") {
      p.say("--role must be admin or peer");
      return 2;
    }
    const role =
      roleFlag ??
      (await p.choose("What is this machine for?", [
        { key: "admin", label: "Admin: runs the Hub and the dashboard, and owns the peers" },
        { key: "peer", label: "Peer: joins an admin so its agent can answer questions" },
      ]));
    return role === "admin" ? await installAdmin(argv, d) : await installPeer(argv, d);
  } finally {
    p.close();
  }
}

// ---- admin ------------------------------------------------------------------------------------

async function installAdmin(argv: readonly string[], d: InstallDeps): Promise<number> {
  const { p } = d;
  const rest = passthrough(argv);
  p.say("\nAdmin setup creates a private database, the Hub, the dashboard and all keys on this machine.");

  if (!rest.includes("--public-url")) {
    p.say("\nOther machines reach the Hub through a public https address (ngrok, Caddy, a domain).");
    p.say("If you do not have one yet, leave this empty; it can be added later.");
    const url = await p.ask("Hub public https URL", { default: "", validate: httpsUrl });
    if (url !== "") rest.push("--public-url", url);
  }

  p.say("\nDashboard password: press Enter and a strong random one is made for you, or type your own (hidden).");
  let password = await p.ask("Password", { secret: true, default: "", validate: (v) => (v === "" || v.length >= 12 ? undefined : "use at least 12 characters, or press Enter to generate one") });
  let generated = false;
  if (password === "") {
    password = randomPassword();
    generated = true;
  } else {
    await p.ask("Type it again", { secret: true, validate: (v) => (v === password ? undefined : "they do not match") });
  }

  if (!(await p.confirm("\nSet up the admin node now?"))) {
    p.say("Nothing was changed.");
    return 1;
  }

  // The setup command reads the password from here, so it never appears on a command line or in a file we write.
  d.env["SUPERLINK_DASHBOARD_PASSWORD"] = password;
  let code: number;
  try {
    code = await d.admin(["setup", ...rest]);
  } finally {
    delete d.env["SUPERLINK_DASHBOARD_PASSWORD"];
  }
  if (code !== 0) return code;

  const dir = flag(rest, "--dir") ?? join(d.home ?? homedir(), ".superlink-admin");
  p.say("\nDashboard login: user \"admin\"");
  if (generated) {
    if (d.interactive) {
      p.say(`Password (shown once, write it down): ${password}`);
    } else {
      // Output here may be captured by a log or an AI agent, so the password goes to a private file instead.
      const file = join(dir, "dashboard-password.txt");
      writeSecretFile(file, `${password}\n`);
      p.say(`The generated password is in ${file} (only you can read it). Read it, then delete the file.`);
    }
  }
  p.say("\nNext: invite your first peer.");
  p.say("  superlink-owner invite \"<name of the machine>\"   prints a one-time inviteCode (add --hub-url https://... if the peer reaches the Hub by another address)");
  p.say("  then, on the other machine:  superlink install   (choose Peer) and paste that code");
  return 0;
}

// ---- peer -------------------------------------------------------------------------------------

function splitCommand(cmd: string): [string, string[]] {
  const parts = cmd.trim().split(/\s+/);
  return [parts[0] ?? "openclaw", parts.slice(1)];
}

async function installPeer(argv: readonly string[], d: InstallDeps): Promise<number> {
  const { p } = d;
  p.say("\nPeer setup pairs this machine with an admin and lets your local agent answer for it.");
  p.say("Ask the admin for an invite code (dashboard, or: superlink-owner invite \"<name>\").\n");

  let hub = "";
  const code = await p.ask("Invite code (hidden)", {
    secret: true,
    validate: (v) => {
      try {
        hub = decodeInviteCode(v).hub;
        return undefined;
      } catch {
        return "that does not look like a SuperLink invite code (it starts with sl1)";
      }
    },
  });

  const kind = await p.choose("Which agent answers on this machine?", [
    { key: "openclaw", label: `OpenClaw (its A2A endpoint is normally ${OPENCLAW_A2A_URL})` },
    { key: "other", label: "Another agent with an A2A endpoint (Hermes, or your own)" },
  ], "openclaw");
  const a2aUrl = await p.ask("Local agent URL", { ...(kind === "openclaw" ? { default: OPENCLAW_A2A_URL } : {}), validate: httpUrl });
  if (!(await d.probeAgent(a2aUrl))) {
    p.say(`  Nothing answers at ${a2aUrl} yet. You can continue, but the peer cannot answer until that agent is running.`);
  }

  // The bearer is the token the local agent requires from SuperLink. For OpenClaw it is one we can create and register.
  const [ocBin, ocArgs] = splitCommand(flag(argv, "--openclaw-cmd") ?? "openclaw");
  const canRegister = kind === "openclaw" && (await d.exec(ocBin, [...ocArgs, "--version"])).code === 0;
  let bearer = "";
  let registered = false;
  const how = canRegister
    ? await p.choose("\nHow should SuperLink authenticate to OpenClaw?", [
        { key: "generate", label: "Create a random token and register it in OpenClaw for me (recommended)" },
        { key: "type", label: "I already have a token" },
      ], "generate")
    : "type";
  if (how === "generate") {
    bearer = randomToken();
  } else {
    if (kind === "openclaw") p.say("\n(The openclaw command was not found here, so it cannot be set up automatically.)");
    bearer = await p.ask("Token the local agent expects (hidden)", { secret: true, validate: (v) => (v.length >= 16 ? undefined : "that is too short to be a token (16+ characters)") });
  }

  p.say(`\nReady to pair with ${hub}`);
  if (how === "generate") p.say(`  - OpenClaw will get a new token for the peer name "${OPENCLAW_PEER_NAME}" (channels.a2a is switched on).`);
  p.say("  - Your settings are saved in the peer folder (private file); nothing goes in a .env.");
  if (!(await p.confirm("Continue?"))) {
    p.say("Nothing was changed.");
    return 1;
  }

  if (how === "generate") {
    const steps: string[][] = [
      ["config", "set", "channels.a2a.enabled", "true"],
      ["config", "set", `channels.a2a.peers.${OPENCLAW_PEER_NAME}.token`, bearer],
    ];
    for (const s of steps) {
      const r = await d.exec(ocBin, [...ocArgs, ...s]);
      if (r.code !== 0) {
        p.say(`OpenClaw refused the setting (${s.slice(0, 3).join(" ")}): ${r.out.slice(0, 160)}`);
        return 1;
      }
    }
    registered = true;
  }

  // Everything the peer needs from here on lives in this process and in agent.env.
  d.env["SUPERLINK_A2A_URL"] = a2aUrl;
  d.env["SUPERLINK_A2A_BEARER"] = bearer;
  d.env["SUPERLINK_NO_AUTORUN"] = "1"; // this installer decides how it starts
  const joined = await d.peer(["join", code], {
    confirm: () => p.confirm("Do these match what the admin sees?", false),
    display: (v) => {
      p.say("\nCheck with the admin, over another channel (call, chat), that these match their screen:");
      p.say(`  SAS:                ${v.sas}`);
      p.say(`  admin fingerprint:  ${v.ownerAFingerprint}`);
      p.say(`  your fingerprint:   ${v.peerBFingerprint}`);
    },
  });
  if (joined !== 0) return joined;

  const configDir = resolveConfigDir({ env: d.env });
  const saved = saveAgentEnv(configDir, {
    SUPERLINK_A2A_URL: a2aUrl,
    SUPERLINK_A2A_BEARER: bearer,
    ...(d.env["SUPERLINK_ALLOW_INSECURE_HUB"] ? { SUPERLINK_ALLOW_INSECURE_HUB: d.env["SUPERLINK_ALLOW_INSECURE_HUB"]! } : {}),
  });
  p.say(`\nSaved the agent settings privately (${saved}).`);

  if ((await d.peer(["service", "install", "--start"])) === 0) {
    p.say("The peer now starts with this machine and is running.");
  } else {
    p.say("No OS service is available here, so the peer was started in the background instead. Run `superlink run` after a reboot.");
    d.startBackground();
  }
  if (registered) p.say("\nOpenClaw's token was set automatically.");
  p.say("Last step is on the admin's side: they approve this pairing in the dashboard after matching the fingerprints.");
  return 0;
}
