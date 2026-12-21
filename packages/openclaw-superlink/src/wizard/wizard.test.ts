import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScriptedPrompter, InputEnded } from "./prompt.js";
import { randomPassword, randomToken } from "./random.js";
import { runInstall, type InstallDeps } from "./install.js";
import { encodeInviteCode } from "../peer/invite-code.js";
import { loadEnvFileIfPresent } from "../peer/autostart.js";

const INVITE = encodeInviteCode({ hub: "https://hub.example.com", token: "one-time-secret-token" });

function harness(answers: string[], over: Partial<InstallDeps> = {}) {
  const p = createScriptedPrompter(answers);
  const peerDir = mkdtempSync(join(tmpdir(), "sl-wiz-peer-"));
  const adminHome = mkdtempSync(join(tmpdir(), "sl-wiz-home-"));
  const env: Record<string, string | undefined> = { SUPERLINK_PEER_CONFIG_DIR: peerDir };
  const adminCalls: { argv: string[]; password: string | undefined }[] = [];
  const peerCalls: string[][] = [];
  const execCalls: string[][] = [];
  let background = 0;
  let sasConfirmed: boolean | undefined;
  const deps: InstallDeps = {
    p,
    admin: async (argv) => {
      adminCalls.push({ argv, password: env["SUPERLINK_DASHBOARD_PASSWORD"] });
      const i = argv.indexOf("--dir");
      if (i >= 0) mkdirSync(argv[i + 1]!, { recursive: true });
      return 0;
    },
    peer: async (argv, io) => {
      peerCalls.push(argv);
      if (argv[0] === "join" && io?.display && io.confirm) {
        io.display({ sas: "123456", ownerAFingerprint: "AAAA", peerBFingerprint: "BBBB" } as never);
        sasConfirmed = await io.confirm({} as never);
      }
      return 0;
    },
    startBackground: () => void background++,
    env,
    interactive: true,
    home: adminHome,
    probeAgent: async () => true,
    exec: async (file, args) => (execCalls.push([file, ...args]), { code: 0, out: "" }),
    ...over,
  };
  return { p, deps, env, peerDir, adminHome, adminCalls, peerCalls, execCalls, background: () => background, sas: () => sasConfirmed };
}

test("random values: right length, no ambiguous characters, different every time", () => {
  const a = randomPassword();
  assert.equal(a.length, 20);
  assert.doesNotMatch(a, /[0OIl1]/);
  assert.notEqual(a, randomPassword());
  assert.match(randomToken(), /^[0-9a-f]{64}$/);
  assert.throws(() => randomPassword(8));
});

test("a secret answer is asked hidden, a default fills an empty answer, and bad input is asked again", async () => {
  const p = createScriptedPrompter(["", "x", "9", "2"]);
  assert.equal(await p.ask("Name", { default: "bob" }), "bob");
  assert.equal(await p.choose("Pick", [{ key: "a", label: "A" }, { key: "b", label: "B" }]), "b"); // "x" and "9" are asked again
  await assert.rejects(createScriptedPrompter([]).ask("x"), InputEnded);
  const s = createScriptedPrompter(["pw"]);
  await s.ask("Secret", { secret: true });
  assert.deepEqual(s.asked, [{ secret: true }]);
  assert.equal(await createScriptedPrompter(["yes"]).confirm("ok?", false), true);
  assert.equal(await createScriptedPrompter([""]).confirm("ok?", false), false);
});

test("admin: Enter generates the password; it reaches setup through the environment only, then is removed", async () => {
  const h = harness(["1", "", "", "y"]);
  assert.equal(await runInstall([], h.deps), 0);
  assert.equal(h.adminCalls.length, 1);
  const call = h.adminCalls[0]!;
  assert.deepEqual(call.argv, ["setup"]);
  assert.match(call.password ?? "", /^[A-Za-z2-9]{20}$/);
  assert.equal(h.env["SUPERLINK_DASHBOARD_PASSWORD"], undefined);
  assert.ok(h.p.shown.join("").includes(call.password!), "an interactive user is shown the generated password once");
  assert.ok(!existsSync(join(h.adminHome, ".superlink-admin", "dashboard-password.txt")));
});

test("admin: when nobody is watching the screen the generated password goes to a private file, not the output", async () => {
  const h = harness(["1", "", "", "y"], { interactive: false });
  const dir = join(h.adminHome, "adm");
  assert.equal(await runInstall(["--dir", dir], h.deps), 0);
  assert.equal(h.adminCalls[0]!.argv.join(" "), `setup --dir ${dir}`);
  const out = h.p.shown.join("");
  assert.ok(!out.includes(h.adminCalls[0]!.password!));
  const file = join(dir, "dashboard-password.txt");
  assert.equal(readFileSync(file, "utf8").trim(), h.adminCalls[0]!.password);
  assert.ok(out.includes(file), "the user is told where it is");
});

test("admin: a typed password must be 12+ characters and typed twice; a public URL is passed on; declining changes nothing", async () => {
  const h = harness(["1", "https://hub.example.com", "short", "a-long-enough-password", "different", "a-long-enough-password", "y"]);
  assert.equal(await runInstall([], h.deps), 0);
  assert.deepEqual(h.adminCalls[0]!.argv, ["setup", "--public-url", "https://hub.example.com"]);
  assert.equal(h.adminCalls[0]!.password, "a-long-enough-password");
  assert.ok(!h.p.shown.join("").includes("a-long-enough-password"), "a password the user typed is never printed back");

  const no = harness(["1", "", "", "n"]);
  assert.equal(await runInstall([], no.deps), 1);
  assert.equal(no.adminCalls.length, 0);
});

test("admin: an http public URL is refused", async () => {
  const h = harness(["1", "http://insecure.example.com", "https://ok.example.com", "", "y"]);
  await runInstall([], h.deps);
  assert.deepEqual(h.adminCalls[0]!.argv, ["setup", "--public-url", "https://ok.example.com"]);
});

test("peer with OpenClaw: a random token is registered in OpenClaw, saved privately, and never printed", async () => {
  // role, invite, agent=openclaw, url(default), how=generate, continue, SAS yes, (service ok)
  const h = harness(["2", INVITE, "1", "", "1", "y", "y"]);
  assert.equal(await runInstall([], h.deps), 0);

  const set = h.execCalls.find((c) => c.includes("channels.a2a.peers.superlink.token"))!;
  assert.ok(set, "the token was registered with OpenClaw");
  const token = set[set.length - 1]!;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.ok(h.execCalls.some((c) => c.join(" ").includes("channels.a2a.enabled true")));

  assert.deepEqual(h.peerCalls[0], ["join", INVITE]);
  assert.equal(h.sas(), true);
  assert.deepEqual(h.peerCalls[1], ["service", "install", "--start"]);
  assert.equal(h.background(), 0);
  assert.equal(h.env["SUPERLINK_NO_AUTORUN"], "1");

  const file = join(h.peerDir, "agent.env");
  const text = readFileSync(file, "utf8");
  assert.match(text, new RegExp(`SUPERLINK_A2A_BEARER=${token}`));
  assert.match(text, /SUPERLINK_A2A_URL=http:\/\/127\.0\.0\.1:18789/);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);

  const shown = h.p.shown.join("");
  assert.ok(!shown.includes(token) && !shown.includes(INVITE) && !shown.includes("one-time-secret-token"), "no secret is printed");

  // A later `superlink run` finds its settings without any environment.
  const later: Record<string, string | undefined> = {};
  assert.equal(loadEnvFileIfPresent(file, later), true);
  assert.equal(later["SUPERLINK_A2A_BEARER"], token);
});

test("peer: without the openclaw command the user types the token; nothing is registered", async () => {
  const h = harness(["2", INVITE, "1", "", "my-own-token-0123456789", "y", "y"], { exec: async () => ({ code: 127, out: "" }) });
  assert.equal(await runInstall([], h.deps), 0);
  assert.equal(h.env["SUPERLINK_A2A_BEARER"], "my-own-token-0123456789");
  assert.match(readFileSync(join(h.peerDir, "agent.env"), "utf8"), /my-own-token-0123456789/);
});

test("peer: a bad invite code is asked again; a refusal from OpenClaw stops before pairing", async () => {
  const h = harness(["2", "garbage", INVITE, "1", "", "1", "y"], {
    exec: async (_f, a) => (a.includes("--version") ? { code: 0, out: "" } : { code: 1, out: "denied" }),
  });
  assert.equal(await runInstall([], h.deps), 1);
  assert.equal(h.peerCalls.length, 0, "no pairing happened");
  assert.ok(!existsSync(join(h.peerDir, "agent.env")));
  assert.match(h.p.shown.join(""), /does not look like a SuperLink invite code/);
});

test("peer: a failed pairing saves nothing; no OS service falls back to a background start", async () => {
  const failed = harness(["2", INVITE, "1", "", "1", "y", "n"], { peer: async () => 1 });
  assert.equal(await runInstall([], failed.deps), 1);
  assert.ok(!existsSync(join(failed.peerDir, "agent.env")));

  const noService = harness(["2", INVITE, "1", "", "1", "y", "y"], {
    peer: async (argv) => (argv[0] === "service" ? 1 : 0),
  });
  assert.equal(await runInstall([], noService.deps), 0);
  assert.equal(noService.background(), 1);
});

test("an unreachable local agent is a warning, not a stop; an unknown role is rejected", async () => {
  const h = harness(["2", INVITE, "1", "", "1", "y", "y"], { probeAgent: async () => false });
  assert.equal(await runInstall([], h.deps), 0);
  assert.match(h.p.shown.join(""), /Nothing answers at/);
  assert.equal(await runInstall(["--role", "boss"], harness([]).deps), 2);
});
