import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeInviteCode, encodeInviteCode } from "./invite-code.js";

test("invite code round-trips its versioned Hub URL and token", () => {
  const invite = { hub: "https://hub.example/superlink", token: "one-time-token" };
  assert.deepEqual(decodeInviteCode(encodeInviteCode(invite)), invite);
});

test("invite code rejects malformed prefixes, payloads, URLs, and control characters without echoing input", () => {
  const invalid = [
    "wrong.payload",
    "sl1.!",
    `sl1.${Buffer.from(JSON.stringify({ v: 2, hub: "https://hub.example", token: "token" })).toString("base64url")}`,
    `sl1.${Buffer.from(JSON.stringify({ v: 1, hub: "file:///tmp", token: "token" })).toString("base64url")}`,
    `sl1.${Buffer.from(JSON.stringify({ v: 1, hub: "https://hub.example", token: "bad\ntoken" })).toString("base64url")}`,
    "sl1." + "A".repeat(9000),
  ];
  for (const code of invalid) {
    assert.throws(() => decodeInviteCode(code), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(code), false);
      return true;
    });
  }
});