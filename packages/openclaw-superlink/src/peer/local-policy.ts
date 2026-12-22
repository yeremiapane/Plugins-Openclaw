// Per-machine policy owned by whoever controls this computer (edited by the local peer console).
// A remote admin cannot change it: it is a file in the peer's own config dir, read at peer start.
// Also the local audit trail (content-free JSON lines) the console displays.

import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface LocalPolicy {
  /** false: this machine refuses skill writes whatever the Hub says. */
  skillWrite?: boolean;
  /** true: allow Hermes profile administration. */
  agentAdmin?: boolean;
}

export const policyPath = (configDir: string): string => join(configDir, "local-policy.json");
export const auditPath = (configDir: string): string => join(configDir, "audit.log");

export function readLocalPolicy(configDir: string): LocalPolicy {
  try {
    const raw = JSON.parse(readFileSync(policyPath(configDir), "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    const o = raw as Record<string, unknown>;
    return {
      ...(typeof o["skillWrite"] === "boolean" ? { skillWrite: o["skillWrite"] } : {}),
      ...(typeof o["agentAdmin"] === "boolean" ? { agentAdmin: o["agentAdmin"] } : {}),
    };
  } catch {
    return {};
  }
}

export function writeLocalPolicy(configDir: string, p: LocalPolicy): void {
  const path = policyPath(configDir);
  writeFileSync(path, JSON.stringify(p, null, 2), { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows */
  }
}

/** A `false` in the file always wins (veto); a `true` only fills in what the environment left unset. */
export function applyLocalPolicy(env: Record<string, string | undefined>, configDir: string): LocalPolicy {
  const p = readLocalPolicy(configDir);
  if (p.skillWrite === false) env["SUPERLINK_SKILL_WRITE"] = "0";
  else if (p.skillWrite === true && !env["SUPERLINK_SKILL_WRITE"]) env["SUPERLINK_SKILL_WRITE"] = "1";
  if (p.agentAdmin === false) env["SUPERLINK_AGENT_ADMIN"] = "0";
  else if (p.agentAdmin === true && !env["SUPERLINK_AGENT_ADMIN"]) env["SUPERLINK_AGENT_ADMIN"] = "1";
  return p;
}

/**
 * Keeps a long-running process in step with local-policy.json. The operator's own environment values are remembered
 * once; every call puts them back and applies the file again, so turning management on or off with a command takes
 * effect in the running Gateway without a restart.
 */
export function policySyncer(env: Record<string, string | undefined>, configDir: string): () => LocalPolicy {
  const keys = ["SUPERLINK_SKILL_WRITE", "SUPERLINK_AGENT_ADMIN"] as const;
  const base = keys.map((k) => env[k]);
  return () => {
    keys.forEach((k, i) => {
      if (base[i] === undefined) delete env[k];
      else env[k] = base[i];
    });
    return applyLocalPolicy(env, configDir);
  };
}

export interface AuditEntry {
  ts: string;
  event: string;
  conversationId?: string;
  ok: boolean;
  detail?: string;
}

/** Never throws and never records message content. */
export function appendAudit(configDir: string, e: Omit<AuditEntry, "ts">): void {
  try {
    const path = auditPath(configDir);
    const fresh = !existsSync(path);
    appendFileSync(path, `${JSON.stringify({ ts: new Date().toISOString(), ...e })}\n`, { mode: 0o600 });
    if (fresh) chmodSync(path, 0o600);
  } catch {
    /* auditing must not break the peer */
  }
}
