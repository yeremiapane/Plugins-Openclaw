import { test } from "node:test";
import assert from "node:assert/strict";
import { agentsFromConfig, OwnerAgentReporter } from "./agent-report.js";

test("agentsFromConfig reads entries map and list, drops invalid ids", () => {
  assert.deepEqual(
    agentsFromConfig({ agents: { entries: { main: {}, superuser: { name: "Asisten Nadia" }, "BAD id": {} } } }),
    [{ id: "main", name: "" }, { id: "superuser", name: "Asisten Nadia" }],
  );
  assert.deepEqual(agentsFromConfig({ agents: { list: [{ id: "External", name: "Resepsionis" }, { id: "external" }] } }), [
    { id: "external", name: "Resepsionis" },
  ]);
  assert.deepEqual(agentsFromConfig(undefined), []);
});

test("OwnerAgentReporter reports from the service context config", async () => {
  let got: unknown;
  const r = new OwnerAgentReporter({ hub: { reportOwnerAgents: async (a) => void (got = a) }, intervalMs: 3_600_000 });
  await r.startWithContext({ config: { agents: { entries: { main: {} } } } });
  await r.reportOnce();
  await r.stop();
  assert.deepEqual(got, [{ id: "main", name: "" }]);
});

test("agents report their model: own setting, object form, then the default", () => {
  const config = {
    agents: {
      defaults: { model: { primary: "claude-sonnet-5-5" } },
      list: [
        { id: "own", model: "gpt-4o" },
        { id: "obj", model: { primary: "claude-opus-5-5", fallbacks: ["x"] } },
        { id: "plain" },
        { id: "bad", model: "has spaces; rm" },
      ],
    },
  };
  assert.deepEqual(agentsFromConfig(config), [
    { id: "own", name: "", model: "gpt-4o" },
    { id: "obj", name: "", model: "claude-opus-5-5" },
    { id: "plain", name: "", model: "claude-sonnet-5-5" },
    { id: "bad", name: "", model: "claude-sonnet-5-5" },
  ]);
  assert.deepEqual(agentsFromConfig({ agents: { list: [{ id: "a" }] } }), [{ id: "a", name: "" }]);
});
