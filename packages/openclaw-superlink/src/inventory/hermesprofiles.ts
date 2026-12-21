import { stat } from "node:fs/promises";
import { tightenDirectory, tightenFile } from "./dirlock.js";
import { dirname, join } from "node:path";
import type { ConfigResult } from "./agentconfig.js";
import { asOwner, clean, run, tidy } from "./secrets.js";

/**
 * Adding and removing the profiles of one Hermes install through Hermes' own `hermes profile`
 * commands. A profile is Hermes' unit of "another agent": its own settings, keys, skills and
 * gateway. Deleting exports the profile to an archive first and only then deletes it.
 */

const ID_RE = /^[a-z][a-z0-9]{1,30}$/;
const DESC_RE = /^[^\u0000-\u001f\u007f"`$\\]{1,120}$/u;

const fail = (message: string): ConfigResult => ({ ok: false, message });

export interface Profile {
  id: string;
  gateway: string;
}

async function hermes(configFile: string, args: string[], timeoutMs = 120_000): Promise<{ code: number; out: string }> {
  return run("hermes", args, { timeoutMs, as: await asOwner(configFile), maxOut: 200_000 });
}

export async function listProfiles(configFile: string): Promise<Profile[]> {
  const r = await hermes(configFile, ["profile", "list"], 60_000);
  const lines = clean(r.out).split("\n");
  const start = lines.findIndex((l) => /^\s*─{3,}/.test(l));
  if (r.code !== 0 || start < 0) throw new Error(`cannot list profiles: ${tidy(r.out)}`);
  const res: Profile[] = [];
  for (const l of lines.slice(start + 1)) {
    const m = /^\s*[◆*]?\s*([a-z0-9][a-z0-9_-]{0,63})\s+(\S+)\s+(\S+)/.exec(l);
    if (m) res.push({ id: m[1]!, gateway: m[3]! });
  }
  return res;
}

function parse(content: string): Record<string, unknown> | string {
  try {
    const v = JSON.parse(content) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : "invalid profile request";
  } catch {
    return "invalid profile request";
  }
}

export async function hermesAgentAdmin(op: "agent-add" | "agent-update" | "agent-delete", profile: string, configFile: string, content: string): Promise<ConfigResult> {
  const req = parse(content);
  if (typeof req === "string") return fail(req);
  try {
    if (op === "agent-update") return fail("a Hermes profile has no identity to change from here");
    return op === "agent-add" ? await add(configFile, req) : await remove(configFile, profile, req);
  } catch (e) {
    return fail(e instanceof Error ? e.message.slice(0, 140) : "error");
  }
}

async function add(configFile: string, req: Record<string, unknown>): Promise<ConfigResult> {
  const id = req["id"];
  if (typeof id !== "string" || !ID_RE.test(id) || id === "default") return fail("id: lowercase letters and digits, starting with a letter (2-31 characters)");
  const desc = req["description"];
  if (desc !== undefined && desc !== "" && (typeof desc !== "string" || !DESC_RE.test(desc))) return fail("description: plain text of at most 120 characters");
  if ((await listProfiles(configFile)).some((p) => p.id === id)) return fail(`a profile named ${id} already exists`);
  const clone = req["clone"] === "true";
  // Bot tokens and allow-lists of messaging channels are never copied: two profiles on one token fight over it.
  const r = await hermes(configFile, ["profile", "create", ...(clone ? ["--clone"] : []), ...(typeof desc === "string" && desc !== "" ? ["--description", desc] : []), "--no-alias", id]);
  if (r.code !== 0) return fail(`could not create the profile: ${tidy(r.out)}`);
  if (!(await listProfiles(configFile)).some((p) => p.id === id)) return fail("Hermes did not list the new profile afterwards; nothing was confirmed");
  return { ok: true, message: `profile ${id} created${clone ? " (settings, keys and skills copied from the default profile; chat channels were not)" : " (empty: add a model and keys from Tools & plugin)"}` };
}

async function remove(configFile: string, id: string, req: Record<string, unknown>): Promise<ConfigResult> {
  const target = typeof req["profile"] === "string" ? req["profile"] : id;
  if (req["confirm"] !== target) return fail("deletion needs the profile's id typed as confirmation");
  if (!ID_RE.test(target) || target === "default") return fail("the default profile cannot be deleted");
  if (!(await listProfiles(configFile)).some((x) => x.id === target)) return fail("Hermes does not list this profile");
  // `profile list` shows the install-wide gateway for every row, so look for this profile's own pid file.
  if (await stat(join(dirname(configFile), "profiles", target, "gateway.pid")).then(() => true, () => false)) return fail("this profile's gateway is running; stop it first");
  const dir = join(dirname(configFile), "archive");
  const owner = await asOwner(configFile);
  try {
    await tightenDirectory(dir, owner);
  } catch (e) {
    return fail(e instanceof Error ? e.message : "archive path is not a directory");
  }
  const file = join(dir, `${target}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}.tar.gz`);
  const ex = await hermes(configFile, ["profile", "export", "-o", file, target], 300_000);
  const size = ex.code === 0 ? (await stat(file).catch(() => undefined))?.size ?? 0 : 0;
  if (size === 0) return fail(`the backup archive could not be made, so nothing was deleted: ${tidy(ex.out)}`);
  if (!(await tightenFile(file))) return fail("the backup archive is not a regular file, so nothing was deleted");
  const del = await hermes(configFile, ["profile", "delete", "-y", target], 120_000);
  if (del.code !== 0) return fail(`delete failed (archive kept at ${file}): ${tidy(del.out)}`);
  if ((await listProfiles(configFile)).some((x) => x.id === target)) return fail(`Hermes still lists the profile (archive kept at ${file})`);
  return { ok: true, message: `profile ${target} deleted; a backup is at ${file}` };
}
