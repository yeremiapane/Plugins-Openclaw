import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentRuntime, ReportedAgent } from "../hub-client/types.js";
import type { SkillTarget } from "./executor.js";
import { nodeFs, scanAgentFiles, scanSkillsDir, type FsLike } from "./skills.js";

const SLUG_RE = /[^a-z0-9_-]+/g;

function slug(s: string): string {
  return s.toLowerCase().replace(SLUG_RE, "-").replace(/^-+|-+$/g, "").slice(0, 50);
}

export interface HostInventory {
  claude: ReportedAgent[];
  codex: ReportedAgent[];
}

/**
 * Read-only inventory of the coding agents installed on this machine. Only
 * names and one-line descriptions leave the machine: never file bodies,
 * settings, tokens or history.
 *
 * Claude Code: one "claude-code" agent carrying the global skills, plus one
 * agent per `~/.claude/agents/*.md` subagent. Codex: one "codex" agent
 * carrying `~/.codex/skills`.
 */
export async function collectHostInventory(home: string = homedir(), fs: FsLike = nodeFs): Promise<HostInventory> {
  const claudeSkills = await scanSkillsDir(join(home, ".claude", "skills"), fs);
  const claude: ReportedAgent[] = [
    { id: "claude-code", name: "Claude Code", description: "Skills global di ~/.claude/skills", skills: claudeSkills },
  ];
  for (const a of await scanAgentFiles(join(home, ".claude", "agents"), fs)) {
    const id = `claude-${slug(a.file)}`;
    if (id === "claude-" || claude.some((c) => c.id === id)) continue;
    claude.push({ id, name: a.name, ...(a.description === "" ? {} : { description: a.description }) });
    if (claude.length >= 50) break;
  }
  const codexSkills = await scanSkillsDir(join(home, ".codex", "skills"), fs);
  const codex: ReportedAgent[] = [
    { id: "codex", name: "Codex", description: "Skills di ~/.codex/skills", skills: codexSkills },
  ];
  for (const a of claude) {
    a.runtime = "claude";
    // Subagents use the same global skill folder. Showing it only on the first card hid every install.
    if (a.id !== "claude-code") a.skills = claudeSkills.map((s) => ({ ...s }));
  }
  for (const a of codex) a.runtime = "codex";
  return { claude, codex };
}

export interface HostReportHub {
  reportOwnerAgents(agents: readonly ReportedAgent[], runtime?: AgentRuntime): Promise<unknown>;
}

/** Publish the host inventory, one runtime at a time so each refresh only replaces its own rows. */
export async function reportHostInventory(
  hub: HostReportHub,
  inv: HostInventory,
  only: ReadonlySet<AgentRuntime> = new Set<AgentRuntime>(["claude", "codex"]),
): Promise<void> {
  if (only.has("claude")) await hub.reportOwnerAgents(inv.claude, "claude");
  if (only.has("codex")) await hub.reportOwnerAgents(inv.codex, "codex");
}

/**
 * Skills directories this machine manages for Claude Code and Codex, keyed by
 * the agent ids the inventory reports ("claude-code" and "codex"). Subagent
 * definitions are not skills and are never written.
 */
export function hostSkillTargets(home: string = homedir(), runtimes: ReadonlySet<AgentRuntime> = new Set<AgentRuntime>(["claude", "codex"])): SkillTarget[] {
  const out: SkillTarget[] = [];
  if (runtimes.has("claude")) out.push({ runtime: "claude", configFile: join(home, ".claude", "settings.json"), rootFor: (id) => (id === "claude-code" || id.startsWith("claude-") ? join(home, ".claude", "skills") : undefined) });
  if (runtimes.has("codex")) out.push({ runtime: "codex", configFile: join(home, ".codex", "config.toml"), rootFor: (id) => (id === "codex" ? join(home, ".codex", "skills") : undefined) });
  return out;
}
