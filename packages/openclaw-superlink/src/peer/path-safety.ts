// Normalizes untrusted paths and requires them to remain under an allowed root.
// This is lexical confinement only: writable in-root symlinks can still escape.

import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

export class PathSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSafetyError";
  }
}

export function resolveWithinWorkspace(workspaceRoot: string, relativePath: string): string {
  if (typeof workspaceRoot !== "string" || workspaceRoot.length === 0) {
    throw new PathSafetyError("resolveWithinWorkspace: workspaceRoot is required");
  }
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new PathSafetyError("resolveWithinWorkspace: path is required");
  }
  if (relativePath.includes("\u0000")) {
    throw new PathSafetyError("resolveWithinWorkspace: path rejected");
  }

  const root = resolve(workspaceRoot);
  const resolved = resolve(root, relativePath);
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    throw new PathSafetyError("resolveWithinWorkspace: path escapes the workspace root");
  }
  return resolved;
}

export function resolveWithinAnyWorkspace(roots: readonly string[], relativePath: string): string {
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new PathSafetyError("resolveWithinAnyWorkspace: at least one workspace root is required");
  }
  for (const root of roots) {
    try {
      return resolveWithinWorkspace(root, relativePath);
    } catch {
    }
  }
  throw new PathSafetyError("resolveWithinAnyWorkspace: path escapes every configured workspace root");
}

/** The real path of a file that stays inside one real workspace root. A symlink that leaves the root is refused. */
export function realpathWithinWorkspace(lexicalPath: string, roots: readonly string[]): string {
  let real: string;
  try {
    real = realpathSync(lexicalPath);
  } catch {
    throw new PathSafetyError("resolveWithinWorkspace: path rejected");
  }
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      continue;
    }
    if (real === realRoot || real.startsWith(realRoot + sep)) return real;
  }
  throw new PathSafetyError("resolveWithinWorkspace: path escapes the workspace root");
}
