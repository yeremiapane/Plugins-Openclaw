import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ENV_A2A_BEARER,
  ENV_ATTACH_EXTRA_ROOTS,
  ENV_BACKOFF_BASE_MS,
  ENV_BACKOFF_MAX_MS,
  ENV_HEARTBEAT_MS,
  ENV_WORKSPACE_ROOT,
  resolveA2aBearer,
  resolveAttachExtraRoots,
  resolveBackoffConfig,
  resolveHeartbeatIntervalMs,
  resolveWorkspaceRoot,
} from "./run-config.js";

test("resolveA2aBearer: param beats env", () => {
  assert.equal(
    resolveA2aBearer({ a2aBearer: "param-token", env: { [ENV_A2A_BEARER]: "env-token" } }),
    "param-token",
  );
});

test("resolveA2aBearer: falls back to env when param is unset", () => {
  assert.equal(resolveA2aBearer({ env: { [ENV_A2A_BEARER]: "env-token" } }), "env-token");
});

test("resolveA2aBearer: undefined when neither param nor env is set", () => {
  assert.equal(resolveA2aBearer({ env: {} }), undefined);
});

test("resolveWorkspaceRoot: param beats env", () => {
  assert.equal(
    resolveWorkspaceRoot({ workspaceRoot: "/param/root", env: { [ENV_WORKSPACE_ROOT]: "/env/root" } }),
    "/param/root",
  );
});

test("resolveWorkspaceRoot: falls back to env when param is unset", () => {
  assert.equal(resolveWorkspaceRoot({ env: { [ENV_WORKSPACE_ROOT]: "/env/root" } }), "/env/root");
});

test("resolveWorkspaceRoot: undefined when neither param nor env is set (no default)", () => {
  assert.equal(resolveWorkspaceRoot({ env: {} }), undefined);
});

test("resolveAttachExtraRoots: param beats env", () => {
  assert.deepEqual(
    resolveAttachExtraRoots({ attachExtraRoots: ["/param/a"], env: { [ENV_ATTACH_EXTRA_ROOTS]: "/env/a,/env/b" } }),
    ["/param/a"],
  );
});

test("resolveAttachExtraRoots: parses comma-separated env, trims whitespace, drops empty entries", () => {
  assert.deepEqual(
    resolveAttachExtraRoots({ env: { [ENV_ATTACH_EXTRA_ROOTS]: " /env/a , /env/b ,,/env/c" } }),
    ["/env/a", "/env/b", "/env/c"],
  );
});

test("resolveAttachExtraRoots: empty array when neither param nor env is set (no default)", () => {
  assert.deepEqual(resolveAttachExtraRoots({ env: {} }), []);
});

test("resolveHeartbeatIntervalMs: param beats env beats default", () => {
  assert.equal(
    resolveHeartbeatIntervalMs({ heartbeatIntervalMs: 1234, env: { [ENV_HEARTBEAT_MS]: "9999" } }),
    1234,
  );
});

test("resolveHeartbeatIntervalMs: env used when param unset", () => {
  assert.equal(resolveHeartbeatIntervalMs({ env: { [ENV_HEARTBEAT_MS]: "9999" } }), 9999);
});

test("resolveHeartbeatIntervalMs: default when neither set", () => {
  assert.equal(resolveHeartbeatIntervalMs({ env: {} }), 30_000);
});

test("resolveHeartbeatIntervalMs: garbage env (non-numeric) falls back to default", () => {
  assert.equal(resolveHeartbeatIntervalMs({ env: { [ENV_HEARTBEAT_MS]: "not-a-number" } }), 30_000);
});

test("resolveHeartbeatIntervalMs: zero env falls back to default", () => {
  assert.equal(resolveHeartbeatIntervalMs({ env: { [ENV_HEARTBEAT_MS]: "0" } }), 30_000);
});

test("resolveHeartbeatIntervalMs: negative env falls back to default", () => {
  assert.equal(resolveHeartbeatIntervalMs({ env: { [ENV_HEARTBEAT_MS]: "-5" } }), 30_000);
});

test("resolveHeartbeatIntervalMs: non-integer env falls back to default", () => {
  assert.equal(resolveHeartbeatIntervalMs({ env: { [ENV_HEARTBEAT_MS]: "12.5" } }), 30_000);
});

test("resolveHeartbeatIntervalMs: invalid param falls back to env, then default", () => {
  assert.equal(
    resolveHeartbeatIntervalMs({ heartbeatIntervalMs: -1, env: { [ENV_HEARTBEAT_MS]: "5000" } }),
    5000,
  );
});

test("resolveBackoffConfig: param beats env beats default for both fields", () => {
  assert.deepEqual(
    resolveBackoffConfig({
      backoffBaseMs: 111,
      backoffMaxMs: 222,
      env: { [ENV_BACKOFF_BASE_MS]: "333", [ENV_BACKOFF_MAX_MS]: "444" },
    }),
    { baseDelayMs: 111, maxDelayMs: 222 },
  );
});

test("resolveBackoffConfig: env used when params unset", () => {
  assert.deepEqual(
    resolveBackoffConfig({ env: { [ENV_BACKOFF_BASE_MS]: "333", [ENV_BACKOFF_MAX_MS]: "444" } }),
    { baseDelayMs: 333, maxDelayMs: 444 },
  );
});

test("resolveBackoffConfig: defaults when neither set", () => {
  assert.deepEqual(resolveBackoffConfig({ env: {} }), { baseDelayMs: 500, maxDelayMs: 30_000 });
});

test("resolveBackoffConfig: garbage/zero/negative env values fall back to defaults independently", () => {
  assert.deepEqual(
    resolveBackoffConfig({
      env: { [ENV_BACKOFF_BASE_MS]: "nope", [ENV_BACKOFF_MAX_MS]: "-10" },
    }),
    { baseDelayMs: 500, maxDelayMs: 30_000 },
  );
  assert.deepEqual(
    resolveBackoffConfig({
      env: { [ENV_BACKOFF_BASE_MS]: "0", [ENV_BACKOFF_MAX_MS]: "600" },
    }),
    { baseDelayMs: 500, maxDelayMs: 600 },
  );
});
