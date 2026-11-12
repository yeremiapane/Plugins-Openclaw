import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_AGENTS_MD_PATH, ENV_SKIP_AGENTS_MD, ensureAgentsMdSection, type CoachSection } from "./agents-md-coach.js";

const SECTION: CoachSection = {
  heading: "## SuperLink Test Section",
  body: "## SuperLink Test Section\n\nSome coaching text.",
};

function tmp(initial?: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "superlink-agents-md-coach-"));
  const path = join(dir, "AGENTS.md");
  if (initial !== undefined) writeFileSync(path, initial, "utf8");
  return { dir, path };
}

test("writes the section before '## Make It Yours' when present", () => {
  const { dir, path } = tmp("# AGENTS.md\n\n## Make It Yours\n\ncustom stuff\n");
  try {
    const result = ensureAgentsMdSection(SECTION, { [ENV_AGENTS_MD_PATH]: path });
    assert.equal(result.status, "written");
    const content = readFileSync(path, "utf8");
    assert.ok(content.includes(SECTION.heading));
    assert.ok(content.indexOf(SECTION.heading) < content.indexOf("## Make It Yours"));
    assert.ok(content.includes("custom stuff"), "existing content below Make It Yours must survive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appends at end of file when '## Make It Yours' is absent", () => {
  const { dir, path } = tmp("# AGENTS.md\n\nsome other content\n");
  try {
    const result = ensureAgentsMdSection(SECTION, { [ENV_AGENTS_MD_PATH]: path });
    assert.equal(result.status, "written");
    const content = readFileSync(path, "utf8");
    assert.ok(content.startsWith("# AGENTS.md\n\nsome other content"));
    assert.ok(content.includes(SECTION.heading));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("is idempotent: a second call makes no further change", () => {
  const { dir, path } = tmp("# AGENTS.md\n\n## Make It Yours\n\nstuff\n");
  try {
    ensureAgentsMdSection(SECTION, { [ENV_AGENTS_MD_PATH]: path });
    const after1 = readFileSync(path, "utf8");
    const second = ensureAgentsMdSection(SECTION, { [ENV_AGENTS_MD_PATH]: path });
    assert.equal(second.status, "already-present");
    assert.equal(readFileSync(path, "utf8"), after1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skips without touching anything when the file does not exist", () => {
  const dir = mkdtempSync(join(tmpdir(), "superlink-agents-md-coach-missing-"));
  const path = join(dir, "nope", "AGENTS.md");
  try {
    const result = ensureAgentsMdSection(SECTION, { [ENV_AGENTS_MD_PATH]: path });
    assert.equal(result.status, "skipped-missing-file");
    assert.throws(() => readFileSync(path, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skips when OPENCLAW_SUPERLINK_SKIP_AGENTS_MD is set, even if the file exists", () => {
  const { dir, path } = tmp("# AGENTS.md\n\n## Make It Yours\n\nstuff\n");
  try {
    const result = ensureAgentsMdSection(SECTION, { [ENV_AGENTS_MD_PATH]: path, [ENV_SKIP_AGENTS_MD]: "1" });
    assert.equal(result.status, "skipped-disabled");
    assert.ok(!readFileSync(path, "utf8").includes(SECTION.heading));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reports an error status instead of throwing when the file cannot be written", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tmp("# AGENTS.md\n\n## Make It Yours\n\nstuff\n");
  try {
    chmodSync(path, 0o400);
    const result = ensureAgentsMdSection(SECTION, { [ENV_AGENTS_MD_PATH]: path });
    assert.equal(result.status, "error");
    assert.ok(result.error instanceof Error);
  } finally {
    chmodSync(path, 0o600);
    rmSync(dir, { recursive: true, force: true });
  }
});
