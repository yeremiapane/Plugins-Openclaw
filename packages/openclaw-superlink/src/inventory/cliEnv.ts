import { chownSync, lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A faster start for the agents' own CLIs.
 *
 * Every agent CLI is a large program that is read and compiled again on each start. Some images forbid keeping the
 * compiled files (PYTHONDONTWRITEBYTECODE=1 with a read-only cache folder), so every call pays for it: measured on a
 * Hermes container, `plugins list` took 4-13 s and 2.5 s once a writable cache was used. Python CLIs get a bytecode
 * cache and Node CLIs (22.1 and later) a compile cache.
 *
 * The cache lives in the temporary directory, not in the agent's home: that home is often a slow mounted drive,
 * where the same cache made things slower (10 s). The folder is private to one user and is checked before use, so
 * nobody else on the machine can plant compiled code there.
 *
 * An explicit PYTHONPYCACHEPREFIX or NODE_COMPILE_CACHE set by the user is always kept.
 */

const checked = new Map<string, boolean>();

function privateDir(dir: string, owner: { uid: number; gid: number } | undefined): boolean {
  const known = checked.get(dir);
  if (known !== undefined) return known;
  let good = false;
  try {
    try {
      mkdirSync(dir, { mode: 0o700 });
      if (owner && process.getuid?.() === 0) chownSync(dir, owner.uid, owner.gid);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const st = lstatSync(dir);
    const want = owner?.uid ?? process.getuid?.();
    good = st.isDirectory() && !st.isSymbolicLink() && (want === undefined || st.uid === want) && (process.platform === "win32" || (st.mode & 0o077) === 0);
  } catch {
    good = false;
  }
  checked.set(dir, good);
  return good;
}

/** The environment for one CLI call: `base` plus the cache settings. `base` itself is not changed. */
export function fastStartEnv(base: NodeJS.ProcessEnv = process.env, owner?: { uid: number; gid: number }): NodeJS.ProcessEnv {
  const uid = owner?.uid ?? process.getuid?.();
  const dir = join(tmpdir(), uid === undefined ? "superlink-cli-cache" : `superlink-cli-cache-${String(uid)}`);
  const env: NodeJS.ProcessEnv = { ...base };
  const wantPy = !env.PYTHONPYCACHEPREFIX;
  const wantNode = !env.NODE_COMPILE_CACHE;
  if ((!wantPy && !wantNode) || !privateDir(dir, owner)) return env;
  if (wantPy) {
    env.PYTHONPYCACHEPREFIX = join(dir, "py");
    delete env.PYTHONDONTWRITEBYTECODE;
  }
  if (wantNode) env.NODE_COMPILE_CACHE = join(dir, "node");
  return env;
}

/** Forgets which folders were checked. For tests. */
export function resetFastStartCheck(): void {
  checked.clear();
}
