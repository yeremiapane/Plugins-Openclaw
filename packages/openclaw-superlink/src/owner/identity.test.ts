import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ENV_CONFIG_DIR,
  ENV_HUB_URL,
  ENV_OWNER_BEARER,
  createOwnerIdentity,
  loadOwnerIdentity,
  ownerIdentityFromSeed,
  ownerKeyPath,
  resolveOwnerConfig,
} from "./identity.js";

test("resolveOwnerConfig prefers explicit params over env", () => {
  const cfg = resolveOwnerConfig({
    hubBaseUrl: "https://param",
    bearer: "param-bearer",
    configDir: "/cfg",
    env: { [ENV_HUB_URL]: "https://env", [ENV_OWNER_BEARER]: "env-bearer" },
  });
  assert.equal(cfg.hubBaseUrl, "https://param");
  assert.equal(cfg.bearer, "param-bearer");
  assert.equal(cfg.configDir, "/cfg");
});

test("resolveOwnerConfig reads env and applies the default config dir", () => {
  const cfg = resolveOwnerConfig({
    env: { [ENV_HUB_URL]: "https://env", [ENV_OWNER_BEARER]: "env-bearer" },
    defaultConfigDir: "/default",
  });
  assert.equal(cfg.hubBaseUrl, "https://env");
  assert.equal(cfg.configDir, "/default");
});

test("resolveOwnerConfig treats an empty-string ENV_CONFIG_DIR (Compose's ${VAR:-}) as unset", () => {
  const cfg = resolveOwnerConfig({
    env: { [ENV_HUB_URL]: "https://env", [ENV_OWNER_BEARER]: "env-bearer", [ENV_CONFIG_DIR]: "" },
    defaultConfigDir: "/default",
  });
  assert.equal(cfg.configDir, "/default");
});

test("resolveOwnerConfig fails closed with no bearer AND never echoes a bearer value", () => {
  assert.throws(
    () => resolveOwnerConfig({ hubBaseUrl: "https://h", configDir: "/c", env: {} }),
    (e: unknown) => e instanceof Error && !e.message.includes("env-bearer") && /bearer/.test(e.message),
  );
});

test("resolveOwnerConfig allows https and loopback http, and refuses other http", () => {
  const base = { bearer: "b", configDir: "/c", env: {} };
  assert.equal(resolveOwnerConfig({ ...base, hubBaseUrl: "https://hub.example" }).hubBaseUrl, "https://hub.example");
  assert.equal(resolveOwnerConfig({ ...base, hubBaseUrl: "http://127.0.0.1:8080" }).hubBaseUrl, "http://127.0.0.1:8080");
  assert.throws(() => resolveOwnerConfig({ ...base, hubBaseUrl: "http://hub.example" }), /https/);
  const allowed = resolveOwnerConfig({
    ...base,
    hubBaseUrl: "http://hub.example",
    env: { SUPERLINK_ALLOW_INSECURE_HUB: "1" },
  });
  assert.equal(allowed.hubBaseUrl, "http://hub.example");
});

test("seeded identity is deterministic and exposes only PUBLIC material", () => {
  const a = ownerIdentityFromSeed(new Uint8Array(32).fill(1));
  const b = ownerIdentityFromSeed(new Uint8Array(32).fill(1));
  assert.equal(a.publicKeyBase64Url(), b.publicKeyBase64Url());
  assert.equal(a.fingerprint, b.fingerprint);
  assert.ok(!JSON.stringify(a).includes("privateKey"));
  assert.deepEqual(Object.keys(a), ["publicKey", "fingerprint"]);
});

test("createOwnerIdentity persists a key that loadOwnerIdentity reproduces", () => {
  const dir = mkdtempSync(join(tmpdir(), "superlink-owner-"));
  try {
    const path = ownerKeyPath(dir);
    const created = createOwnerIdentity(path);
    const loaded = loadOwnerIdentity(path);
    assert.equal(loaded.publicKeyBase64Url(), created.publicKeyBase64Url());
    assert.equal(loaded.fingerprint, created.fingerprint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
