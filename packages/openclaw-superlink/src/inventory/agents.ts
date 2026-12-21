import { execFile } from "node:child_process";
import { fastStartEnv } from "./cliEnv.js";
import { stat } from "node:fs/promises";
import { tightenDirectory, tightenFile } from "./dirlock.js";
import { basename, dirname, join } from "node:path";
import type { AgentRuntime } from "../hub-client/types.js";
import { writeAgentConfig, type ConfigResult } from "./agentconfig.js";
import { hermesAgentAdmin } from "./hermesprofiles.js";

/**
 * Adding, renaming and deleting the agents of one OpenClaw gateway, always through OpenClaw's own
 * `openclaw agents` commands (never by editing its files). Deleting archives the agent first.
 */

const ID_RE = /^[a-z][a-z0-9-]{1,30}$/;
const RESERVED = new Set(["main", "default", "all", "none"]);
const TEXT_RE = /^[^\u0000-\u001f\u007f]{1,60}$/u;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

interface Listed {
  id: string;
  name?: string;
  workspace?: string;
  agentDir?: string;
  bindings?: number;
  isDefault?: boolean;
}

function cli(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 << 20, windowsHide: true, env: fastStartEnv() }, (e, out, err) => {
      const code = e === null ? 0 : typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : 1;
      resolve({ code, out: String(out), err: String(err) });
    });
  });
}

/** One readable line from CLI output: plugin-trust warnings are noise, the reason is usually the last line. */
const tidy = (s: string): string => {
  const lines = s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("[plugins]"));
  return (lines.slice(-2).join(" ") || "no details").slice(0, 200);
};

async function listAgents(): Promise<Listed[]> {
  const r = await cli("openclaw", ["--no-color", "agents", "list", "--json"], 60_000);
  const at = r.out.indexOf("[");
  if (r.code !== 0 || at < 0) throw new Error(`cannot list agents: ${tidy(r.err || r.out)}`);
  const arr = JSON.parse(r.out.slice(at)) as unknown;
  return Array.isArray(arr) ? (arr as Listed[]).filter((a) => typeof a?.id === "string") : [];
}

function parse(content: string): Record<string, unknown> | string {
  try {
    const v = JSON.parse(content) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : "invalid agent request";
  } catch {
    return "invalid agent request";
  }
}

function text(v: unknown, what: string): string | undefined {
  if (v === undefined || v === "") return undefined;
  if (typeof v !== "string" || !TEXT_RE.test(v)) throw new Error(`${what}: text of at most 60 characters, no control characters`);
  return v;
}

async function setIdentity(id: string, req: Record<string, unknown>): Promise<string | undefined> {
  const name = text(req["name"], "name");
  const emoji = text(req["emoji"], "emoji");
  const theme = text(req["theme"], "theme");
  const args = ["--no-color", "agents", "set-identity", "--agent", id, ...(name ? ["--name", name] : []), ...(emoji ? ["--emoji", emoji] : []), ...(theme ? ["--theme", theme] : [])];
  if (args.length === 5) return "nothing to change: give a name, emoji or theme";
  const r = await cli("openclaw", args, 60_000);
  return r.code === 0 ? undefined : `could not set the identity: ${tidy(r.err || r.out)}`;
}

async function addAgent(configFile: string, req: Record<string, unknown>): Promise<ConfigResult> {
  const id = req["id"];
  if (typeof id !== "string" || !ID_RE.test(id) || RESERVED.has(id)) return { ok: false, message: "id: lowercase letters, digits and dashes, starting with a letter (2-31 characters), not a reserved name" };
  const model = req["model"];
  if (model !== undefined && model !== "" && (typeof model !== "string" || !MODEL_RE.test(model))) return { ok: false, message: "model: not an accepted value" };
  const existing = await listAgents();
  if (existing.some((a) => a.id === id)) return { ok: false, message: `an agent named ${id} already exists` };
  const sibling = existing.find((a) => a.workspace !== undefined && basename(a.workspace).startsWith("ws-"));
  const base = sibling?.workspace !== undefined ? dirname(sibling.workspace) : join(dirname(configFile), "workspaces");
  const workspace = join(base, `ws-${id}`);
  if (existing.some((a) => a.workspace === workspace)) return { ok: false, message: "that workspace folder is already used by another agent" };
  const added = await cli("openclaw", ["--no-color", "agents", "add", id, "--workspace", workspace, "--non-interactive", ...(typeof model === "string" && model !== "" ? ["--model", model] : [])], 120_000);
  if (added.code !== 0) return { ok: false, message: `could not add the agent: ${tidy(added.err || added.out)}` };
  if (!(await listAgents()).some((a) => a.id === id)) return { ok: false, message: "OpenClaw did not list the new agent afterwards; nothing was confirmed" };
  const identity = req["name"] || req["emoji"] || req["theme"] ? await setIdentity(id, req) : undefined;
  // Fallback models are settings of the new agent's own entry, written the same way the settings form does.
  const fb = req["fallbacks"];
  let fallbackNote = "";
  if (typeof fb === "string" && fb !== "") {
    const w = await writeAgentConfig("openclaw", configFile, JSON.stringify({ fallbacks: fb }), id);
    if (!w.ok) fallbackNote = `; fallback models not set: ${w.message}`;
  }
  return { ok: true, message: `agent ${id} added (workspace ${workspace})${identity ? `; identity not set: ${identity}` : ""}${fallbackNote}` };
}

async function updateAgent(agentId: string, req: Record<string, unknown>): Promise<ConfigResult> {
  if (!(await listAgents()).some((a) => a.id === agentId)) return { ok: false, message: "OpenClaw does not list this agent" };
  const err = await setIdentity(agentId, req);
  return err === undefined ? { ok: true, message: `identity of ${agentId} updated` } : { ok: false, message: err };
}

async function deleteAgent(configFile: string, agentId: string, req: Record<string, unknown>): Promise<ConfigResult> {
  if (req["confirm"] !== agentId) return { ok: false, message: "deletion needs the agent's id typed as confirmation" };
  if (process.platform === "win32") return { ok: false, message: "deleting agents is only supported on Linux gateways" };
  const all = await listAgents();
  const a = all.find((x) => x.id === agentId);
  if (!a) return { ok: false, message: "OpenClaw does not list this agent" };
  if (RESERVED.has(agentId) || a.isDefault === true) return { ok: false, message: "the default agent cannot be deleted" };
  if ((a.bindings ?? 0) > 0) return { ok: false, message: `this agent still has ${a.bindings} routing rule(s); remove them first (openclaw agents unbind)` };
  const dirs = [a.workspace, a.agentDir && basename(a.agentDir) === "agent" && basename(dirname(a.agentDir)) === agentId ? dirname(a.agentDir) : a.agentDir].filter((d): d is string => typeof d === "string" && d.startsWith("/") && d.length > 8);
  if (dirs.length === 0) return { ok: false, message: "this agent has no folders OpenClaw can report; refusing to delete blind" };
  for (const o of all) if (o.id !== agentId && (dirs.includes(o.workspace ?? "\u0000") || dirs.includes(o.agentDir ?? "\u0000"))) return { ok: false, message: `its folder is shared with agent ${o.id}; deleting would remove ${o.id}'s data too` };
  // Archive first; delete only once the archive exists and is not empty.
  const dir = join(dirname(configFile), "archive");
  try {
    await tightenDirectory(dir);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "archive path is not a directory" };
  }
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const file = join(dir, `${agentId}-${stamp}.tgz`);
  const tar = await cli("tar", ["-czf", file, "-C", "/", ...dirs.map((d) => d.replace(/^\/+/, ""))], 300_000);
  const size = tar.code === 0 ? (await stat(file).catch(() => undefined))?.size ?? 0 : 0;
  if (size === 0) return { ok: false, message: `the backup archive could not be made, so nothing was deleted: ${tidy(tar.err)}` };
  if (!(await tightenFile(file))) return { ok: false, message: "the backup archive is not a regular file, so nothing was deleted" };
  const del = await cli("openclaw", ["--no-color", "agents", "delete", agentId, "--force"], 120_000);
  if (del.code !== 0) return { ok: false, message: `delete failed (archive kept at ${file}): ${tidy(del.err || del.out)}` };
  if ((await listAgents()).some((x) => x.id === agentId)) return { ok: false, message: `OpenClaw still lists the agent (archive kept at ${file})` };
  return { ok: true, message: `agent ${agentId} removed from the gateway; its folders (${dirs.join(", ")}) were left on disk by OpenClaw and a backup is at ${file}` };
}

export async function agentAdmin(op: "agent-add" | "agent-update" | "agent-delete", agentId: string, configFile: string | undefined, content: string, runtime: AgentRuntime = "openclaw"): Promise<ConfigResult> {
  if (configFile === undefined) return { ok: false, message: "this machine has no settings file for this gateway" };
  if (runtime === "hermes") return await hermesAgentAdmin(op, agentId, configFile, content);
  if (runtime !== "openclaw") return { ok: false, message: `${runtime} has no agents to add or remove here` };
  const req = parse(content);
  if (typeof req === "string") return { ok: false, message: req };
  try {
    if (op === "agent-add") return await addAgent(configFile, req);
    if (op === "agent-update") return await updateAgent(agentId, req);
    return await deleteAgent(configFile, agentId, req);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message.slice(0, 140) : "error" };
  }
}
