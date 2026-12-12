import { test } from "node:test";
import assert from "node:assert/strict";
import { reportedHermesProfiles, resolveHermesPaths } from "./session.js";

test("a Hermes profile command uses that profile's config and skills, not the default", () => {
  const configFile = "/home/agent/.hermes/config.yaml";
  const skillsDir = "/home/agent/.hermes/skills";
  const resolved = resolveHermesPaths({
    configFile,
    skillsDir,
    agentId: "bob",
    exists: (p) => p === "/home/agent/.hermes/profiles/bob",
  });
  assert.equal(resolved.configFile, "/home/agent/.hermes/profiles/bob/config.yaml");
  assert.equal(resolved.skillsDir, "/home/agent/.hermes/profiles/bob/skills");
});

test("a Hermes profile reports the skills in its own folder", async () => {
  const got = await reportedHermesProfiles("/home/agent/.hermes/config.yaml", [{ id: "default" }, { id: "hermes2" }], async (dir) => {
    assert.equal(dir, "/home/agent/.hermes/profiles/hermes2/skills");
    return [{ name: "systematic-debugging" }];
  });
  assert.deepEqual(got, [{ id: "hermes2", name: "hermes2", description: "Hermes profile", runtime: "hermes", skills: [{ name: "systematic-debugging" }] }]);
});

test("the card agent keeps the default Hermes paths when it is not a profile directory", () => {
  const resolved = resolveHermesPaths({
    configFile: "/home/agent/.hermes/config.yaml",
    skillsDir: "/home/agent/.hermes/skills",
    agentId: "Hermes",
    exists: () => false,
  });
  assert.equal(resolved.configFile, "/home/agent/.hermes/config.yaml");
  assert.equal(resolved.skillsDir, "/home/agent/.hermes/skills");
});
