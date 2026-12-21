import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ENV_ADMIN_DIR, OWNER_LINK_FILE, applyOwnerLink, readOwnerLink, writeOwnerLink } from "./link.js";
import { resolveOwnerConfig } from "../owner/identity.js";
import { defaultReleaseTag, packageVersion } from "../shared/version.js";

function adminDir(): { dir: string; token: string } {
  const dir = resolve(mkdtempSync(join(tmpdir(), "sl-admin-")));
  const token = join(dir, "owner-token");
  writeFileSync(token, "tok-123\n");
  writeOwnerLink(dir, { hubUrl: "http://127.0.0.1:8080", bearerFile: token, configDir: dir });
  return { dir, token };
}

/** An env whose peer config dir is empty, so no peer key exists. */
function env(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return { SUPERLINK_PEER_CONFIG_DIR: mkdtempSync(join(tmpdir(), "sl-nopeer-")), ...extra };
}

test("the link round-trips and the owner config resolves with the bearer read from its file", () => {
  const { dir, token } = adminDir();
  const link = readOwnerLink(dir);
  assert.deepEqual(link, { hubUrl: "http://127.0.0.1:8080", bearerFile: token, configDir: dir });
  const e = applyOwnerLink(env({ [ENV_ADMIN_DIR]: dir }));
  assert.equal(e["SUPERLINK_ROLE"], "owner");
  const cfg = resolveOwnerConfig({ env: e });
  assert.equal(cfg.bearer, "tok-123");
  assert.equal(cfg.hubBaseUrl, "http://127.0.0.1:8080");
  assert.equal(cfg.configDir, dir);
  // The bearer itself never lands in the environment.
  assert.equal(e["SUPERLINK_OWNER_BEARER"], undefined);
});

test("explicit settings win over the link", () => {
  const { dir } = adminDir();
  const e = applyOwnerLink(env({ [ENV_ADMIN_DIR]: dir, SUPERLINK_HUB_URL: "https://hub.example", SUPERLINK_OWNER_BEARER: "explicit" }));
  assert.equal(e["SUPERLINK_HUB_URL"], "https://hub.example");
  assert.equal(e["SUPERLINK_OWNER_BEARER_FILE"], undefined);
  assert.equal(resolveOwnerConfig({ env: e }).bearer, "explicit");
});

test("a peer is never turned into an owner", () => {
  const { dir } = adminDir();
  const asPeer = applyOwnerLink(env({ [ENV_ADMIN_DIR]: dir, SUPERLINK_ROLE: "peer" }));
  assert.equal(asPeer["SUPERLINK_ROLE"], "peer");
  assert.equal(asPeer["SUPERLINK_HUB_URL"], undefined);

  // A paired machine (identity key on disk) keeps its role even with no explicit setting.
  const peerDir = mkdtempSync(join(tmpdir(), "sl-peer-"));
  writeFileSync(join(peerDir, "peer.key"), "x");
  const paired = applyOwnerLink({ [ENV_ADMIN_DIR]: dir, SUPERLINK_PEER_CONFIG_DIR: peerDir } as Record<string, string | undefined>);
  assert.equal(paired["SUPERLINK_ROLE"], undefined);
  assert.equal(paired["SUPERLINK_HUB_URL"], undefined);
});

test("no link, or a malformed one, changes nothing", () => {
  const empty = mkdtempSync(join(tmpdir(), "sl-empty-"));
  assert.equal(applyOwnerLink(env({ [ENV_ADMIN_DIR]: empty }))["SUPERLINK_ROLE"], undefined);

  const bad = mkdtempSync(join(tmpdir(), "sl-bad-"));
  for (const body of ["not json", JSON.stringify({ hubUrl: "http://evil.example", bearerFile: "/x", configDir: "/y" }), JSON.stringify({ hubUrl: "http://127.0.0.1:1", bearerFile: "relative", configDir: "/y" })]) {
    writeFileSync(join(bad, OWNER_LINK_FILE), body);
    assert.equal(readOwnerLink(bad), undefined);
    assert.equal(applyOwnerLink(env({ [ENV_ADMIN_DIR]: bad }))["SUPERLINK_ROLE"], undefined);
  }
});

test("a missing bearer file reports a missing bearer without naming the path", () => {
  mkdirSync(join(tmpdir(), "x"), { recursive: true });
  assert.throws(
    () => resolveOwnerConfig({ env: { SUPERLINK_HUB_URL: "http://127.0.0.1:1", SUPERLINK_CONFIG_DIR: "/c", SUPERLINK_OWNER_BEARER_FILE: "/nope/secret-path" } }),
    (e: unknown) => e instanceof Error && /owner bearer is required/.test(e.message) && !e.message.includes("secret-path"),
  );
});

test("the default release tag is the package version", () => {
  assert.match(packageVersion(), /^\d+\.\d+\.\d+/);
  assert.equal(defaultReleaseTag("1.2.3"), "v1.2.3");
  assert.equal(defaultReleaseTag(), `v${packageVersion()}`);
});
