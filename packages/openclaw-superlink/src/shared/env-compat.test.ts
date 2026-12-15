import { test } from "node:test";
import assert from "node:assert/strict";
import { adoptLegacyEnv, modernName } from "./env-compat.js";
import { collectServiceEnv, parseEnvFile } from "../peer/autostart.js";

test("maps old names to SUPERLINK_*, with the two owner-clashing names kept apart", () => {
  assert.equal(modernName("OPENCLAW_SUPERLINK_RUNTIME"), "SUPERLINK_RUNTIME");
  assert.equal(modernName("OPENCLAW_SUPERLINK_CONFIG_DIR"), "SUPERLINK_PEER_CONFIG_DIR");
  assert.equal(modernName("OPENCLAW_SUPERLINK_HUB_URL"), "SUPERLINK_PEER_HUB_URL");
  assert.equal(modernName("OPENCLAW_CONFIG_PATH"), undefined);
});
test("never overrides a new name that is already set", () => {
  const e = adoptLegacyEnv<Record<string, string | undefined>>({ OPENCLAW_SUPERLINK_RUNTIME: "hermes", SUPERLINK_RUNTIME: "openclaw", OPENCLAW_SUPERLINK_SKILLS_DIR: "/s" });
  assert.equal(e["SUPERLINK_RUNTIME"], "openclaw");
  assert.equal(e["SUPERLINK_SKILLS_DIR"], "/s");
});
test("keeps owner secrets out of the service file", () => {
  const out = collectServiceEnv({ SUPERLINK_OWNER_BEARER: "secret-value", SUPERLINK_HUB_URL: "https://h", OPENCLAW_SUPERLINK_RUNTIME: "hermes" }, "/cfg");
  assert.ok(!(Object.keys(out)).includes("SUPERLINK_OWNER_BEARER"));
  assert.ok(!(Object.keys(out)).includes("SUPERLINK_HUB_URL"));
  assert.equal(out["SUPERLINK_RUNTIME"], "hermes");
});
test("reads an old env file and ignores unknown keys", () => {
  const v = parseEnvFile("OPENCLAW_SUPERLINK_RUNTIME=hermes\nPATH=/x\nSUPERLINK_OWNER_BEARER=z\nSUPERLINK_PEER_HUB_URL=https://h\n");
  assert.deepEqual(v, { SUPERLINK_RUNTIME: "hermes", SUPERLINK_PEER_HUB_URL: "https://h" });
});