import { constants, accessSync, statSync } from "node:fs";
import { join } from "node:path";

/** The program a runtime's own CLI is installed as. */
export function runtimeProgram(runtime: string): string | undefined {
  switch (runtime) {
    case "hermes":
    case "openclaw":
    case "claude":
    case "codex":
      return runtime;
    default:
      return undefined;
  }
}

type PathEnv = { PATH?: string | undefined; Path?: string | undefined; PATHEXT?: string | undefined };

/** True when `cmd` is an executable file on PATH. A missing program is not an agent. */
export function commandOnPath(cmd: string, env: PathEnv = process.env): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(cmd)) return false;
  const raw = env.PATH ?? env.Path ?? "";
  if (raw === "") return false;
  const pathSep = process.platform === "win32" ? ";" : ":";
  const exts = process.platform === "win32" ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const dir of raw.split(pathSep)) {
    if (dir === "") continue;
    for (const ext of exts) {
      const suffix = ext !== "" && !cmd.toLowerCase().endsWith(ext.toLowerCase()) ? ext : "";
      try {
        const file = join(dir, cmd + suffix);
        if (!statSync(file).isFile()) continue;
        accessSync(file, constants.X_OK);
        return true;
      } catch {
        // The next PATH entry may hold it.
      }
    }
  }
  return false;
}
