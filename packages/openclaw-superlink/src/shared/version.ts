// The version of this package, read from its own package.json. One version covers the plugin and the Go
// binaries (hub, dashboard, peerconsole), because the release workflow builds them from the same tag.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "@openclaw/superlink";

export function packageVersion(from: string = dirname(fileURLToPath(import.meta.url))): string {
  let dir = from;
  for (let i = 0; i < 6; i++) {
    const file = join(dir, "package.json");
    if (existsSync(file)) {
      try {
        const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: unknown; version?: unknown };
        if (pkg.name === PACKAGE_NAME && typeof pkg.version === "string") return pkg.version;
      } catch {
        // Not ours; keep walking up.
      }
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error("cannot determine the SuperLink version from package.json");
}

/** The release tag that matches this package (`1.27.0` -> `v1.27.0`). */
export function defaultReleaseTag(version: string = packageVersion()): string {
  return `v${version}`;
}
