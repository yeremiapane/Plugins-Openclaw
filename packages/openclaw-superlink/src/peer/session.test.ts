import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { reportedHermesProfiles, resolveHermesPaths } from "./session.js";

test("a Hermes profile command uses that profile's config and skills, not the default", () => {
  // join() so the expected paths use the platform's separator, as the code under test does.
  const home = join("/home/agent", ".hermes");
  const resolved = resolveHermesPaths({
    configFile: join(home, "config.yaml"),
    skillsDir: join(home, "skills"),
    agentId: "bob",
    exists: (p) => p === join(home, "profiles", "bob"),
  });
  assert.equal(resolved.configFile, join(home, "profiles", "bob", "config.yaml"));
  assert.equal(resolved.skillsDir, join(home, "profiles", "bob", "skills"));
});

test("a Hermes profile reports the skills in its own folder", async () => {
  const home = join("/home/agent", ".hermes");
  const got = await reportedHermesProfiles(join(home, "config.yaml"), [{ id: "default" }, { id: "hermes2" }], async (dir) => {
    assert.equal(dir, join(home, "profiles", "hermes2", "skills"));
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
