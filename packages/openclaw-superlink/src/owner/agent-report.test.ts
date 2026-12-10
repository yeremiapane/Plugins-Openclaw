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
