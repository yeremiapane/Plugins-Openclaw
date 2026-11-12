// Idempotent AGENTS.md coaching: additive only, never creates the file,
// never touches anything outside the one section it owns.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ENV_AGENTS_MD_PATH = "OPENCLAW_SUPERLINK_AGENTS_MD_PATH";
export const ENV_SKIP_AGENTS_MD = "OPENCLAW_SUPERLINK_SKIP_AGENTS_MD";

const INSERT_BEFORE_HEADING = "## Make It Yours";

type Env = Record<string, string | undefined>;

export interface CoachSection {
  /** Exact heading line (e.g. "## SuperLink A2A Peer Replies"); doubles as the idempotency marker. */
  heading: string;
  /** Full section body, heading included, no leading/trailing blank lines. */
  body: string;
}

export type EnsureAgentsMdSectionStatus =
  | "written"
  | "already-present"
  | "skipped-disabled"
  | "skipped-missing-file"
  | "error";

export interface EnsureAgentsMdSectionResult {
  status: EnsureAgentsMdSectionStatus;
  path?: string;
  error?: Error;
}

function defaultAgentsMdPath(): string {
  return join(homedir(), ".openclaw", "workspace", "AGENTS.md");
}

export function resolveAgentsMdPath(env: Env = process.env): string | undefined {
  const skip = env[ENV_SKIP_AGENTS_MD];
  if (skip === "1" || skip === "true") return undefined;
  const override = env[ENV_AGENTS_MD_PATH];
  if (override !== undefined && override !== "") return override;
  return defaultAgentsMdPath();
}

export function ensureAgentsMdSection(section: CoachSection, env: Env = process.env): EnsureAgentsMdSectionResult {
  const path = resolveAgentsMdPath(env);
  if (path === undefined) return { status: "skipped-disabled" };
  if (!existsSync(path)) return { status: "skipped-missing-file", path };

  try {
    const current = readFileSync(path, "utf8");
    if (current.includes(section.heading)) return { status: "already-present", path };

    const block = `${section.body.trimEnd()}\n\n`;
    const insertAt = current.indexOf(INSERT_BEFORE_HEADING);
    const next =
      insertAt === -1
        ? `${current.replace(/\s*$/, "")}\n\n${block.trimEnd()}\n`
        : `${current.slice(0, insertAt)}${block}${current.slice(insertAt)}`;

    writeFileSync(path, next, "utf8");
    return { status: "written", path };
  } catch (err) {
    return { status: "error", path, error: err instanceof Error ? err : new Error(String(err)) };
  }
}
