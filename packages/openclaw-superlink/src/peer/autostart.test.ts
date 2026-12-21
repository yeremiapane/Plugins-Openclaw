import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildSpec,
  collectServiceEnv,
  createReconciler,
  installService,
  loadEnvFileFromArgv,
  parseEnvFile,
  refreshService,
  renderEnvFile,
  serviceName,
  serviceStatus,
  uninstallService,
  type ExecFn,
  type ServiceCtx,
} from "./autostart.js";

function ctxFor(platform: ServiceCtx["platform"]): ServiceCtx {
  const root = mkdtempSync(join(tmpdir(), "svc-"));
  return {
    platform,
    nodePath: platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/bin/node",
    cliPath: "/opt/plugin/dist/peer/cli.js",
    configDir: join(root, "cfg"),
    peerId: "peer_01M9HFJV8QWCDMY7VP83BEN673",
    home: join(root, "home"),
    user: "tester",
    account: "PC\\tester",
    uid: 501,
  };
}

/** Records commands; `answers` decides the exit code per "file arg0" prefix (default 0). */
function fakeExec(answers: Record<string, { code: number; out?: string }> = {}): { exec: ExecFn; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    exec: async (file, args) => {
      const key = `${file} ${args.join(" ")}`;
      calls.push(key);
      for (const [prefix, r] of Object.entries(answers)) if (key.startsWith(prefix)) return { code: r.code, out: r.out ?? "" };
      return { code: 0, out: "" };
    },
  };
}

test("service name is unit-safe and stable", () => {
  assert.equal(serviceName("peer_01M9HFJV8QWCDMY7VP83BEN673"), "superlink-peer-01m9hfjv8qwcdmy7vp83ben6");
  assert.match(serviceName("../../etc; rm -rf"), /^superlink-peer-[a-z0-9]+$/);
});

test("env file: only SUPERLINK_* survives, config dir pinned, service flag set", () => {
  const vars = collectServiceEnv(
    { SUPERLINK_PEER_HUB_URL: "https://hub", SUPERLINK_A2A_BEARER: "s3cret", PATH: "/bin", NODE_OPTIONS: "--evil", SUPERLINK_AUTOSTART: "1" },
    "/cfg",
  );
  assert.deepEqual(Object.keys(vars).sort(), ["SUPERLINK_A2A_BEARER", "SUPERLINK_PEER_CONFIG_DIR", "SUPERLINK_PEER_HUB_URL", "SUPERLINK_SERVICE"]);
  assert.deepEqual(parseEnvFile(renderEnvFile(vars)), vars);
  // a tampered file cannot smuggle other variables in
  assert.deepEqual(parseEnvFile("PATH=/x\nNODE_OPTIONS=--y\n# c\nSUPERLINK_PEER_HUB_URL=https://h\n"), { SUPERLINK_PEER_HUB_URL: "https://h" });
  assert.throws(() => collectServiceEnv({ SUPERLINK_PEER_HUB_URL: "a\nPATH=b" }, "/cfg"));
});

test("--env-file fills the environment without overriding what is already set", () => {
  const dir = mkdtempSync(join(tmpdir(), "envf-"));
  const f = join(dir, "service.env");
  writeFileSync(f, "SUPERLINK_PEER_HUB_URL=https://file\nSUPERLINK_RUNTIME=claude\n");
  const env: Record<string, string | undefined> = { SUPERLINK_PEER_HUB_URL: "https://shell" };
  assert.equal(loadEnvFileFromArgv(["run", "--env-file", f], env), f);
  assert.equal(env["SUPERLINK_PEER_HUB_URL"], "https://shell");
  assert.equal(env["SUPERLINK_RUNTIME"], "claude");
  assert.equal(loadEnvFileFromArgv(["run"], env), undefined);
});

test("systemd unit restarts always and keeps secrets out of the unit", () => {
  const s = buildSpec(ctxFor("linux"));
  const unit = s.unit.toString("utf8");
  assert.match(unit, /Restart=always/);
  assert.match(unit, /StartLimitIntervalSec=0/);
  assert.match(unit, /ExecStart="\/usr\/bin\/node" "\/opt\/plugin\/dist\/peer\/cli.js" run --env-file ".*service\.env"/);
  assert.match(unit, /WantedBy=default.target/);
  assert.ok(s.unitPath.replace(/\\/g, "/").endsWith(".config/systemd/user/superlink-peer-01m9hfjv8qwcdmy7vp83ben6.service"));
  const odd = buildSpec({ ...ctxFor("linux"), cliPath: "/opt/100%/cli.js" }).unit.toString("utf8");
  assert.match(odd, /100%%/); // % is a systemd specifier
});

test("launchd plist runs at load and is kept alive; paths are XML-escaped", () => {
  const s = buildSpec({ ...ctxFor("darwin"), cliPath: "/opt/a&b/cli.js" });
  const p = s.unit.toString("utf8");
  assert.match(p, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(p, /<key>KeepAlive<\/key><true\/>/);
  assert.match(p, /a&amp;b/);
  assert.ok(s.unitPath.includes("LaunchAgents") && s.unitPath.endsWith(".plist"));
});

test("windows task is UTF-16, runs at logon, restarts on failure, and quotes for PowerShell", () => {
  const s = buildSpec({ ...ctxFor("win32"), nodePath: "C:\\Users\\O'Neil\\node.exe" });
  assert.equal(s.unit[0], 0xff);
  assert.equal(s.unit[1], 0xfe);
  const xml = s.unit.subarray(2).toString("utf16le");
  assert.match(xml, /<LogonTrigger>/);
  assert.match(xml, /<RestartOnFailure>/);
  // a peer killed with a console exit code (after sleep) is not a "failure": a time trigger repeats, and wake starts it
  assert.match(xml, /<TimeTrigger>\s*<Repetition><Interval>PT5M<\/Interval><\/Repetition>\s*<StartBoundary>2024/);
  assert.match(xml, /<EventTrigger>[\s\S]*Power-Troubleshooter[\s\S]*EventID=1/);
  assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(xml, /O&apos;&apos;Neil/); // PowerShell '' inside XML-escaped text
  assert.match(xml, /exit \$LASTEXITCODE/);
  assert.match(xml, /PC\\tester/);
});

test("install writes a private env file, registers (not starts) and uninstall removes it again", async () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    const ctx = ctxFor(platform);
    const f = fakeExec();
    const msg = await installService(ctx, { SUPERLINK_A2A_BEARER: "s3cret", SUPERLINK_PEER_HUB_URL: "https://hub" }, { exec: f.exec });
    assert.match(msg, /takes over at the next boot/);
    const envFile = join(ctx.configDir, "service.env");
    assert.match(readFileSync(envFile, "utf8"), /A2A_BEARER=s3cret/);
    if (process.platform !== "win32" && platform !== "win32") assert.equal(statSync(envFile).mode & 0o077, 0, `${platform} env file must be private`);
    assert.ok(existsSync(buildSpec(ctx).unitPath));
    assert.ok(!f.calls.some((c) => /start|\/Run|bootstrap/.test(c)), `${platform} must not start a second copy: ${f.calls.join(" | ")}`);
    if (platform === "linux") assert.ok(f.calls.some((c) => c.startsWith("systemctl --user enable")) && f.calls.some((c) => c.startsWith("loginctl enable-linger")));
    if (platform === "win32") assert.ok(f.calls.some((c) => c.startsWith("schtasks /Create")));

    await installService(ctx, {}, { exec: f.exec }, { start: true });
    assert.ok(f.calls.some((c) => /systemctl --user start|schtasks \/Run|launchctl bootstrap/.test(c)));

    const g = fakeExec();
    const um = await uninstallService(ctx, { exec: g.exec });
    assert.match(um, /keeps running/);
    assert.ok(!existsSync(buildSpec(ctx).unitPath) && !existsSync(envFile));
    assert.ok(!g.calls.some((c) => /\bstop\b|\/End|bootout/.test(c)), "off must not stop the running peer");
    await uninstallService(ctx, { exec: g.exec }, { stop: true });
    assert.ok(g.calls.some((c) => /\bstop\b|\/End|bootout/.test(c)));
  }
});

test("status: linux is-enabled, windows query, macOS plist, and 'unavailable' when no manager", async () => {
  const lin = ctxFor("linux");
  assert.equal(await serviceStatus(lin, fakeExec({ "systemctl --user is-enabled": { code: 0, out: "enabled" } })), "installed");
  assert.equal(await serviceStatus(lin, fakeExec({ "systemctl --user is-enabled": { code: 1, out: "disabled" } })), "not-installed");
  assert.equal(await serviceStatus(lin, fakeExec({ "systemctl --user show-environment": { code: 1 } })), "unavailable");
  const win = ctxFor("win32");
  assert.equal(await serviceStatus(win, fakeExec({ "schtasks /Query": { code: 1 } })), "not-installed");
  assert.equal(await serviceStatus(win, fakeExec({ "schtasks /Query": { code: 127 } })), "unavailable");
  assert.equal(await serviceStatus(win, fakeExec()), "installed");
  const mac = ctxFor("darwin");
  assert.equal(await serviceStatus(mac, fakeExec()), "not-installed");
  await installService(mac, {}, fakeExec());
  assert.equal(await serviceStatus(mac, fakeExec()), "installed");
});

test("reconciler follows the Hub switch, is quiet when nothing changes, and respects the local opt-out", async () => {
  const ctx = ctxFor("linux");
  let enabled = false;
  const calls: string[] = [];
  const exec: ExecFn = async (file, args) => {
    const k = `${file} ${args.join(" ")}`;
    calls.push(k);
    if (k.startsWith("systemctl --user is-enabled")) return { code: enabled ? 0 : 1, out: enabled ? "enabled" : "disabled" };
    if (k.startsWith("systemctl --user enable")) enabled = true;
    if (k.startsWith("systemctl --user disable")) enabled = false;
    return { code: 0, out: "" };
  };
  let t = 0;
  const logs: string[] = [];
  const states: string[] = [];
  const rec = createReconciler({ ctx: () => ctx, env: { SUPERLINK_PEER_HUB_URL: "https://hub" }, io: { exec }, log: (l) => logs.push(l), report: (s) => states.push(s), now: () => t });

  await rec(true);
  assert.equal(enabled, true);
  assert.match(logs.join("\n"), /autostart on/);
  const n = calls.length;
  await rec(true); // same answer, soon after: no OS calls at all
  assert.equal(calls.length, n);
  t += 11 * 60_000;
  await rec(true); // re-check: already installed, so only a status query and no reinstall
  assert.equal(calls.filter((c) => c.startsWith("systemctl --user enable")).length, 1);
  await rec(false);
  assert.equal(enabled, false);
  assert.deepEqual(states, ["installed", "removed"]);

  const off = fakeExec();
  await createReconciler({ ctx: () => ctx, env: { SUPERLINK_AUTOSTART: "0" }, io: { exec: off.exec }, log: () => {} })(true);
  assert.equal(off.calls.length, 0);

  const unavailable: string[] = [];
  await createReconciler({ ctx: () => ctx, env: {}, io: { exec: fakeExec({ "systemctl --user show-environment": { code: 1 } }).exec }, log: () => {}, report: (s) => unavailable.push(s) })(true);
  assert.deepEqual(unavailable, ["unavailable"]);
});

test("an older install is brought up to date without touching the settings file or the running peer", async () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    const ctx = ctxFor(platform);
    const f = fakeExec();
    await installService(ctx, { SUPERLINK_PEER_HUB_URL: "https://hub", SUPERLINK_A2A_BEARER: "secret-bearer" }, { exec: f.exec });
    const spec = buildSpec(ctx);
    const env = readFileSync(join(ctx.configDir, "service.env"), "utf8");

    const same = fakeExec();
    assert.equal(await refreshService(ctx, { exec: same.exec }), false, `${platform}: unchanged definition is left alone`);
    assert.equal(same.calls.length, 0);

    writeFileSync(spec.unitPath, "old definition"); // what a previous version wrote
    const g = fakeExec();
    assert.equal(await refreshService(ctx, { exec: g.exec }), true);
    assert.ok(readFileSync(spec.unitPath).equals(spec.unit), `${platform}: definition rewritten`);
    assert.equal(readFileSync(join(ctx.configDir, "service.env"), "utf8"), env, `${platform}: settings untouched`);
    assert.ok(!g.calls.some((c) => /\bstart\b|\/Run|bootstrap|bootout|\bstop\b|\/End/.test(c)), `${platform}: the running peer is not restarted: ${g.calls.join(" | ")}`);
  }
});

test("the reconciler refreshes a stale definition once and then stays quiet", async () => {
  const ctx = ctxFor("win32");
  await installService(ctx, { SUPERLINK_PEER_HUB_URL: "https://hub" }, { exec: fakeExec().exec });
  writeFileSync(buildSpec(ctx).unitPath, "old definition");
  const logs: string[] = [];
  let t = 0;
  const rec = createReconciler({ ctx: () => ctx, env: {}, io: { exec: fakeExec().exec }, log: (l) => logs.push(l), now: () => t });
  await rec(true);
  assert.match(logs.join("\n"), /definition updated/);
  t += 11 * 60_000;
  await rec(true);
  assert.equal(logs.length, 1);
});
