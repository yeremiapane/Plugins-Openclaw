import { test } from "node:test";
import assert from "node:assert/strict";
import { ENV_OWNER_WORKSPACE_ROOT, resolveOwnerWorkspaceRoot } from "./run-config.js";

test("resolveOwnerWorkspaceRoot: param beats env", () => {
  assert.equal(
    resolveOwnerWorkspaceRoot({ ownerWorkspaceRoot: "/param/root", env: { [ENV_OWNER_WORKSPACE_ROOT]: "/env/root" } }),
    "/param/root",
  );
});

test("resolveOwnerWorkspaceRoot: falls back to env when param is unset", () => {
  assert.equal(resolveOwnerWorkspaceRoot({ env: { [ENV_OWNER_WORKSPACE_ROOT]: "/env/root" } }), "/env/root");
});

test("resolveOwnerWorkspaceRoot: undefined when neither param nor env is set (no default)", () => {
  assert.equal(resolveOwnerWorkspaceRoot({ env: {} }), undefined);
});
