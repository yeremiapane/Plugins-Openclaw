import { test } from "node:test";
import assert from "node:assert/strict";
import { route, type RouterDeps } from "./cli.js";

function harness(env: Record<string, string | undefined> = {}, peerCodes: number[] = []) {
  const calls: { who: "admin" | "peer"; argv: string[] }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps: RouterDeps = {
    install: async (argv) => (calls.push({ who: "admin", argv: ["install", ...argv] }), 0),
    admin: async (argv) => (calls.push({ who: "admin", argv }), 0),
    peer: async (argv) => (calls.push({ who: "peer", argv }), peerCodes.shift() ?? 0),
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    env,
    version: () => "9.9.9",
  };
  return { deps, calls, out, err, env };
}

test("setup admin forwards the rest to the admin setup", async () => {
  const h = harness();
  assert.equal(await route(["setup", "admin", "--no-service", "--dir", "/x"], h.deps), 0);
  assert.deepEqual(h.calls, [{ who: "admin", argv: ["setup", "--no-service", "--dir", "/x"] }]);
});

test("setup without a role is a usage error", async () => {
  const h = harness();
  assert.equal(await route(["setup"], h.deps), 2);
  assert.equal(h.calls.length, 0);
});

test("join pairs, then installs and starts the service when the local agent is configured", async () => {
  const h = harness({ SUPERLINK_A2A_BEARER: "b" });
  assert.equal(await route(["join", "sl1ABC", "--a2a-url", "http://127.0.0.1:18789"], h.deps), 0);
  assert.deepEqual(h.calls.map((c) => c.argv), [["join", "sl1ABC"], ["service", "install", "--start"]]);
  assert.equal(h.env["SUPERLINK_A2A_URL"], "http://127.0.0.1:18789");
  // The service does the starting, so join must not also start a background copy.
  assert.equal(h.env["SUPERLINK_NO_AUTORUN"], "1");
});

test("the invite code is found even when it comes after flags", async () => {
  const h = harness({ SUPERLINK_A2A_BEARER: "b" });
  await route(["join", "--a2a-url", "http://127.0.0.1:1", "--no-service", "sl1XYZ"], h.deps);
  assert.deepEqual(h.calls[0]!.argv, ["join", "sl1XYZ"]);
});

test("join without the agent's bearer pairs but does not install a service that cannot work", async () => {
  const h = harness({});
  assert.equal(await route(["join", "sl1ABC"], h.deps), 0);
  assert.deepEqual(h.calls.map((c) => c.argv), [["join", "sl1ABC"]]);
  // `join` itself explains what is missing (see peer/cli.ts); the router must not install a service that cannot work.
  assert.equal(h.env["SUPERLINK_A2A_BEARER"], undefined);
});

test("join that links the local agent by itself is followed by the service, with no flags or env from the user", async () => {
  const h = harness({});
  h.deps.peer = async (argv) => {
    h.calls.push({ who: "peer", argv });
    if (argv[0] === "join") {
      h.env["SUPERLINK_A2A_URL"] = "http://127.0.0.1:18789"; // what provisioning does inside `join`
      h.env["SUPERLINK_A2A_BEARER"] = "created-during-join";
    }
    return 0;
  };
  assert.equal(await route(["join", "sl1ABC"], h.deps), 0);
  assert.deepEqual(h.calls.map((c) => c.argv), [["join", "sl1ABC"], ["service", "install", "--start"]]);
  assert.equal(h.env["SUPERLINK_NO_AUTORUN"], "1");
});

test("--no-service pairs only and leaves the normal background start alone", async () => {
  const h = harness({ SUPERLINK_A2A_BEARER: "b", SUPERLINK_A2A_URL: "http://127.0.0.1:1" });
  await route(["join", "sl1ABC", "--no-service"], h.deps);
  assert.deepEqual(h.calls.map((c) => c.argv), [["join", "sl1ABC"]]);
  assert.equal(h.env["SUPERLINK_NO_AUTORUN"], undefined);
});

test("a failed join stops there and returns its exit code", async () => {
  const h = harness({ SUPERLINK_A2A_BEARER: "b", SUPERLINK_A2A_URL: "http://127.0.0.1:1" }, [1]);
  assert.equal(await route(["join", "sl1ABC"], h.deps), 1);
  assert.equal(h.calls.length, 1);
});

test("join without a code is a usage error", async () => {
  const h = harness();
  assert.equal(await route(["join", "--no-service"], h.deps), 2);
  assert.equal(h.calls.length, 0);
});

test("status, leave, run and service go to the peer CLI unchanged", async () => {
  for (const argv of [["status"], ["leave"], ["run"], ["service", "status"]]) {
    const h = harness();
    await route(argv, h.deps);
    assert.deepEqual(h.calls, [{ who: "peer", argv }]);
  }
});

test("version prints the package version; unknown commands fail", async () => {
  const h = harness();
  assert.equal(await route(["version"], h.deps), 0);
  assert.deepEqual(h.out, ["9.9.9"]);
  assert.equal(await route(["bogus"], h.deps), 2);
});

test("install hands every argument to the guided installer", async () => {
  const h = harness();
  assert.equal(await route(["install", "--role", "peer", "--openclaw-cmd", "oc"], h.deps), 0);
  assert.deepEqual(h.calls, [{ who: "admin", argv: ["install", "--role", "peer", "--openclaw-cmd", "oc"] }]);
});
