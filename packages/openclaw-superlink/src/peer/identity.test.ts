import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519FromSeed, exportRawPublicKey } from "../crypto/keys.js";
import {
  ENV_CONFIG_DIR,
  ENV_HUB_URL,
  ENV_ALLOW_INSECURE_HUB,
  PeerIdentityStore,
  hubUrlPinned,
  isPinnedHubUrl,
  isSecureHubUrl,
  resolveConfigDir,
  resolveHubBaseUrl,
} from "./identity.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "superlink-id-"));
}

test("resolveConfigDir honours param > env > default precedence", () => {
  assert.equal(resolveConfigDir({ configDir: "/explicit", env: {}, homeDir: "/home/u" }), "/explicit");
  assert.equal(
    resolveConfigDir({ env: { [ENV_CONFIG_DIR]: "/from-env" }, homeDir: "/home/u" }),
    "/from-env",
  );
  assert.equal(resolveConfigDir({ env: {}, homeDir: "/home/u" }), join("/home/u", ".openclaw", "superlink"));
});

test("resolveConfigDir treats an empty-string env value (Compose's ${VAR:-}) as unset", () => {
  assert.equal(
    resolveConfigDir({ env: { [ENV_CONFIG_DIR]: "" }, homeDir: "/home/u" }),
    join("/home/u", ".openclaw", "superlink"),
  );
});

test("resolveHubBaseUrl honours param > env and is undefined when unset", () => {
  assert.equal(resolveHubBaseUrl({ hubBaseUrl: "https://a", env: {} }), "https://a");
  assert.equal(resolveHubBaseUrl({ env: { [ENV_HUB_URL]: "https://b" } }), "https://b");
  assert.equal(resolveHubBaseUrl({ env: {} }), undefined);
});

test("keypair and metadata round-trip through the store, and clear removes both", () => {
  const dir = tmp();
  try {
    const store = new PeerIdentityStore(dir);
    assert.equal(store.hasKey(), false);
    assert.equal(store.loadKeyPair(), null);
    assert.equal(store.loadMetadata(), null);

    const pair = ed25519FromSeed(new Uint8Array(32).fill(9));
    store.saveKeyPair(pair);
    store.saveMetadata({
      hubBaseUrl: "https://hub",
      peerId: "peer-1",
      pairingId: "pair-1",
      ownerAFingerprint: "FP",
      state: "active",
    });

    const loaded = store.loadKeyPair();
    assert.ok(loaded);
    assert.deepEqual(exportRawPublicKey(loaded!.privateKey), pair.publicKey);
    assert.equal(store.loadMetadata()?.peerId, "peer-1");
    store.saveHubPin("https://hub.example");
    assert.equal(store.loadHubPin(), "https://hub.example");

    store.clear();
    assert.equal(store.hasKey(), false);
    assert.equal(store.loadMetadata(), null);
    assert.equal(store.loadHubPin(), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadMetadata returns null for a malformed/partial file (fail-closed)", () => {
  const dir = tmp();
  try {
    const store = new PeerIdentityStore(dir);
    writeFileSync(store.metadataPath, "{ not json");
    assert.equal(store.loadMetadata(), null);
    writeFileSync(store.metadataPath, JSON.stringify({ peerId: "x" }));
    assert.equal(store.loadMetadata(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isSecureHubUrl: https always ok; anything else only with the exact \"1\"/\"true\" opt-in", () => {
  assert.equal(isSecureHubUrl("https://hub", { env: {} }), true);
  assert.equal(isSecureHubUrl("http://hub", { env: {} }), false);
  assert.equal(isSecureHubUrl("ws://hub", { env: {} }), false);
  assert.equal(isSecureHubUrl("HTTPS://hub", { env: {} }), false);
  assert.equal(isSecureHubUrl("http://hub", { env: { [ENV_ALLOW_INSECURE_HUB]: "1" } }), true);
  assert.equal(isSecureHubUrl("http://hub", { env: { [ENV_ALLOW_INSECURE_HUB]: "true" } }), true);
  for (const v of ["0", "false", "yes", "TRUE", " 1", ""]) {
    assert.equal(isSecureHubUrl("http://hub", { env: { [ENV_ALLOW_INSECURE_HUB]: v } }), false, v);
  }
});

test("isPinnedHubUrl: exact match against the pin; fail-closed when unset", () => {
  assert.equal(isPinnedHubUrl("https://hub", { env: {} }), false);
  assert.equal(isPinnedHubUrl("https://hub", { env: { [ENV_HUB_URL]: "https://hub" } }), true);
  assert.equal(isPinnedHubUrl("https://hub", { env: { [ENV_HUB_URL]: "https://hub/" } }), false);
  assert.equal(isPinnedHubUrl("https://evil", { env: { [ENV_HUB_URL]: "https://hub" } }), false);
});

test("isPinnedHubUrl: an explicitly empty pin is treated as unset (fail-closed), not an accidental match", () => {
  assert.equal(isPinnedHubUrl("", { env: { [ENV_HUB_URL]: "" } }), false);
  assert.equal(isPinnedHubUrl("https://hub", { env: { [ENV_HUB_URL]: "" } }), false);
});

test("hubUrlPinned falls back to local hub.pin, but a configured environment pin always wins", () => {
  const dir = tmp();
  try {
    const store = new PeerIdentityStore(dir);
    store.saveHubPin("https://hub.example");
    assert.equal(hubUrlPinned(store, "https://hub.example", {}), true);
    assert.equal(hubUrlPinned(store, "https://other.example", {}), false);
    assert.equal(hubUrlPinned(store, "https://hub.example", { [ENV_HUB_URL]: "https://other.example" }), false);
    assert.equal(hubUrlPinned(store, "https://other.example", { [ENV_HUB_URL]: "https://other.example" }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
