import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ReportedSkill } from "../hub-client/types.js";

const MAX_SKILLS = 100;
const MAX_NAME = 80;
const MAX_DESC = 200;
const HEAD_BYTES = 4096;

export interface FsLike {
  readdir(path: string): Promise<Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>>;
  readHead(path: string): Promise<string>;
}

export const nodeFs: FsLike = {
  // Skills are often symlinks into a shared folder, so resolve each entry with stat().
  readdir: async (p) => {
    const out = [];
    for (const e of await readdir(p, { withFileTypes: true })) {
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        try {
          const st = await stat(join(p, e.name));
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          /* dangling link */
        }
      }
      out.push({ name: e.name, isDirectory: () => isDir, isFile: () => isFile });
    }
    return out;
  },
  readHead: async (p) => {
    const fh = await open(p, "r");
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fh.close();
    }
  },
};

/**
 * Pull `name` and `description` out of a `---` YAML front matter block. Only
 * these two flat keys are read; the body of the file is never looked at.
 */
export function parseFrontmatter(text: string): { name?: string; description?: string } {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (m === null) return {};
  const out: { name?: string; description?: string } = {};
  const lines = (m[1] ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):\s*(.*)$/.exec(lines[i] ?? "");
    if (kv === null) continue;
    let value = (kv[2] ?? "").trim();
    if (value === ">" || value === "|" || value === ">-" || value === "|-") {
      const parts: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1] ?? "")) parts.push((lines[++i] ?? "").trim());
      value = parts.join(" ");
    }
    value = value.replace(/^(["'])(.*)\1$/, "$2").trim();
    if (value !== "") out[kv[1] as "name" | "description"] = value;
  }
  return out;
}

function clean(name: string, description: string | undefined): ReportedSkill | undefined {
  const n = name.trim().slice(0, MAX_NAME);
  if (n === "") return undefined;
  const d = (description ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_DESC);
  return d === "" ? { name: n } : { name: n, description: d };
}

/** List `<dir>/<skill>/SKILL.md` skills. A missing directory is not an error. */
export async function scanSkillsDir(dir: string, fs: FsLike = nodeFs, depth = 1): Promise<ReportedSkill[]> {
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: ReportedSkill[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= MAX_SKILLS) break;
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    try {
      const fm = parseFrontmatter(await fs.readHead(join(dir, e.name, "SKILL.md")));
      const s = clean(fm.name ?? e.name, fm.description);
      if (s !== undefined) out.push(s);
    } catch {
      // Not a skill itself: it may be a category folder holding skills (Hermes layout).
      if (depth > 0) {
        for (const s of await scanSkillsDir(join(dir, e.name), fs, depth - 1)) {
          if (out.length >= MAX_SKILLS) break;
          out.push(s);
        }
      }
    }
  }
  return out;
}

/** List `<dir>/*.md` agent definition files (Claude Code subagents). */
export async function scanAgentFiles(
  dir: string,
  fs: FsLike = nodeFs,
): Promise<Array<{ file: string; name: string; description: string }>> {
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: Array<{ file: string; name: string; description: string }> = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isFile() || !e.name.endsWith(".md")) continue;
    try {
      const fm = parseFrontmatter(await fs.readHead(join(dir, e.name)));
      const base = e.name.replace(/\.md$/, "");
      out.push({ file: base, name: (fm.name ?? base).slice(0, MAX_NAME), description: (fm.description ?? "").replace(/\s+/g, " ").slice(0, 240) });
    } catch {
      /* unreadable: skip */
    }
  }
  return out;
}
