import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { mkdtemp, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installModelCredential, openSealed, SEAL_INFO, secretKeyInfo } from "./secrets.js";

function seal(pubB64: string, secret: string): string {
  const raw = Buffer.from(pubB64, "base64");
  const eph = generateKeyPairSync("x25519");
  const ephPub = eph.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), raw]), format: "der", type: "spki" }) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.concat([ephPub, raw]), SEAL_INFO, 32));
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, nonce);
  const ct = Buffer.concat([c.update(secret, "utf8"), c.final(), c.getAuthTag()]);
  return Buffer.concat([ephPub, nonce, ct]).toString("base64");
}

test("a credential sealed to the machine key opens; tampering and other keys do not", async () => {
  const d = await mkdtemp(join(tmpdir(), "sec-"));
  const cfg = join(d, "config.yaml");
  await writeFile(cfg, "x: 1\n");
  const info = await secretKeyInfo(cfg);
  assert.ok(info.ok);
  const pub = (JSON.parse(info.content!) as { publicKey: string }).publicKey;
  assert.equal(((await stat(join(d, ".superlink-secret-key.pem"))).mode & 0o077), process.platform === "win32" ? (await stat(join(d, ".superlink-secret-key.pem"))).mode & 0o077 : 0);
  // the key is stable across calls
  assert.equal((JSON.parse((await secretKeyInfo(cfg)).content!) as { publicKey: string }).publicKey, pub);
  const sealed = seal(pub, "sk-live-abc12345");
  assert.equal(await openSealed(cfg, sealed), "sk-live-abc12345");
  const bad = Buffer.from(sealed, "base64");
  bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 1;
  await assert.rejects(openSealed(cfg, bad.toString("base64")));
  const other = generateKeyPairSync("x25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
  await assert.rejects(openSealed(cfg, seal(other, "sk-live-abc12345")));
  await assert.rejects(openSealed(cfg, "AAAA"));
});

test("model-install refuses bad input and unsupported runtimes without leaking the key", async () => {
  const d = await mkdtemp(join(tmpdir(), "sec-"));
  const cfg = join(d, "config.yaml");
  await writeFile(cfg, "x: 1\n");
  const pub = (JSON.parse((await secretKeyInfo(cfg)).content!) as { publicKey: string }).publicKey;
  const sealed = seal(pub, "sk-live-abc12345");
  assert.equal((await installModelCredential("hermes", cfg, "nope")).ok, false);
  assert.equal((await installModelCredential("hermes", cfg, JSON.stringify({ provider: "Bad Name", sealed }))).ok, false);
  assert.equal((await installModelCredential("hermes", cfg, JSON.stringify({ provider: "xai", label: "bad;label", sealed }))).ok, false);
  const r = await installModelCredential("codex", cfg, JSON.stringify({ provider: "not-openai", sealed })) // must be refused before any CLI runs;
  assert.equal(r.ok, false);
  assert.match(r.message, /only for/);
  assert.match((await installModelCredential("claude", cfg, JSON.stringify({ provider: "anthropic", sealed }))).message, /no command to store/);
  assert.ok(!JSON.stringify(r).includes("sk-live"));
  const wrong = await installModelCredential("hermes", cfg, JSON.stringify({ provider: "xai", sealed: "AAAA" }));
  assert.equal(wrong.ok, false);
  assert.equal(await readFile(cfg, "utf8"), "x: 1\n");
});

import { loginHint, loginReplyAccepted, parseLoginOutput } from "./secrets.js";

test("login output: codex device code, hermes user_code url, claude OSC link", () => {
  const codex = "Follow these steps\n\n1. Open this link\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mTVWQ-DPDAK\x1b[0m\n";
  assert.deepEqual(parseLoginOutput(codex), { url: "https://auth.openai.com/codex/device", code: "TVWQ-DPDAK" });
  const hermes = "To continue:\n  1. Open: https://accounts.x.ai/oauth2/device?user_code=SKMK-3WWE\n  2. If prompted, enter code: SKMK-3WWE\n";
  assert.deepEqual(parseLoginOutput(hermes), { url: "https://accounts.x.ai/oauth2/device?user_code=SKMK-3WWE", code: "SKMK-3WWE" });
  assert.deepEqual(parseLoginOutput("MCP OAuth: open https://github.com/login/device on any device.\n  Code: ABCD-EFGH\n"), { url: "https://github.com/login/device", code: "ABCD-EFGH" });
  const u = "https://platform.claude.com/oauth/authorize?T-8jmUdJ";
  const claude = `If the browser didn't open, visit:\n\x1b]8;;${u}\x1b\\${u}\x1b]8;;\x1b\\\nPaste code here if prompted > `;
  assert.deepEqual(parseLoginOutput(claude), { url: u });
  assert.deepEqual(parseLoginOutput("nothing here"), {});
  assert.equal(loginReplyAccepted("ABCD-EFGH"), true);
  assert.equal(loginReplyAccepted("http://127.0.0.1:27890/callback?code=abc123XY&state=statevalue&iss=https%3A%2F%2Fexample.com"), true);
  assert.equal(loginReplyAccepted("http://localhost:9/callback?code=abc123XY&state=s"), true);
  assert.equal(loginReplyAccepted("code=abc123XY&state=s"), true);
  assert.equal(loginReplyAccepted("https://evil.example/callback?code=abc123XY&state=s"), false);
  assert.equal(loginReplyAccepted("http://127.0.0.1:9/callback?state=only"), false);
  assert.equal(loginReplyAccepted("http://127.0.0.1:9/callback?code=abc123XY\nmore"), false);
  assert.equal(loginHint("Paste code here if prompted >"), "code");
  assert.equal(loginHint("Open this URL\nhttp://127.0.0.1:54545/callback?code=abc"), "callback");
  assert.equal(loginHint("Server has no registration endpoint; configure oauth.client_id"), "client");
  assert.equal(loginHint("set a personal access token"), "token");
  assert.equal(loginHint("waiting"), "wait");
});

test("qrOutcome reports a linked device and hides a later failure only when it is newer", async () => {
  const { qrOutcome } = await import("./secrets.js");
  assert.equal(qrOutcome("Waiting for scan...\n"), undefined);
  assert.deepEqual(qrOutcome("✅ WhatsApp connected!\n✅ Pairing complete. Credentials saved.\n"), { status: "done", message: "WhatsApp berhasil dipasangkan." });
  assert.equal(qrOutcome("logged out.\nthen ✅ WhatsApp paired successfully!\n")?.status, "done");
  assert.equal(qrOutcome("✅ WhatsApp connected!\n⚠ Pairing may not have completed.")?.status, "failed");
  assert.equal(qrOutcome("Pairing complete")?.message, "Perangkat berhasil dipasangkan.");
});

test("lastQr recognises a terminal QR whose rows contain spaces", async () => {
  const { lastQr } = await import("./secrets.js");
  const row = (i: number): string => `█ ▄▄▄▄▄ █▀ █▀▀     ▄█ ▀▀▄▄▀▄▀█▀▀▄▄█ ▄▄▄▄${"▀".repeat(i % 3)} █`;
  const art = ["▄".repeat(40), ...Array.from({ length: 12 }, (_, i) => row(i)), "▀".repeat(40)].join("\n");
  const got = lastQr(`Scan this QR:\n\n${art}\n\nwaiting`);
  assert.ok(got && got.split("\n").length === 14);
  assert.equal(lastQr("just a normal sentence with   spaces\n".repeat(20)), undefined);
});

test("inPty picks the pseudo-terminal wrapper of each platform", async () => {
  const { inPty } = await import("./secrets.js");
  assert.deepEqual(inPty("hermes whatsapp", "linux"), { cmd: "script", args: ["-qec", "hermes whatsapp", "/dev/null"] });
  assert.deepEqual(inPty("hermes whatsapp", "darwin"), { cmd: "script", args: ["-q", "/dev/null", "sh", "-c", "hermes whatsapp"] });
  assert.equal(inPty("hermes whatsapp", "win32").cmd, "cmd.exe");
});

test("parseEnvSource finds the env variable behind a provider's first credential", async () => {
  const { parseEnvSource } = await import("./secrets.js");
  const out = "nous (1 credentials):\n  #1  a@b.c oauth id=2f priority=0 device_code ←\n\nxai (4 credentials):\n  #1  XAI_API_KEY          api_key id=56af05 priority=0 env:XAI_API_KEY ←\n  #2  Test                 api_key id=64a7d4 priority=1 manual\n\nxai-oauth (1 credentials):\n  #1  device_code          oauth   id=88 priority=0 device_code ←\n";
  assert.equal(parseEnvSource(out, "xai"), "XAI_API_KEY");
  assert.equal(parseEnvSource(out, "nous"), undefined);
  assert.equal(parseEnvSource(out, "xai-oauth"), undefined);
});
