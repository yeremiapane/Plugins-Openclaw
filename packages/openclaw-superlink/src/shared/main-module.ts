// "Was this file started directly?" for the bin entry points.
//
// `import.meta.url === pathToFileURL(process.argv[1])` is false when the bin is started through a symlink, which is
// how npm installs every bin on Linux and macOS (/usr/local/bin/superlink -> .../dist/cli.js). The command then did
// nothing at all and exited 0. Comparing real paths fixes that.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function isMainModule(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return real(fileURLToPath(metaUrl)) === real(argv1);
  } catch {
    return false;
  }
}
