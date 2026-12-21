import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, open, readdir, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, normalize, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { assertPublicHost, pinningFetch, privateSourcesAllowed, publicHttpsUrlAllowed, systemResolve, type HostResolver } from "./netguard.js";

const run = promisify(execFile);
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const NPM_VERSION = /^[A-Za-z0-9._~^+-]{1,64}$/;
const GIT_PART = /^[A-Za-z0-9._-]+$/;

export type FetchFn = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string>; redirect?: "manual" | "follow" }) => Promise<Response>;

export interface InstallResult {
  ok: boolean;
  message: string;
}

type Resolved =
  | { kind: "archive"; url: string; subpath: string }
  | { kind: "file"; url: string }
  /** A package the admin uploaded to the Hub; fetched with this machine's own credentials. */
  | { kind: "package"; id: string };

const PACKAGE_ID = /^skp_[0-9A-HJKMNP-TV-Z]{26}$/;

/** Same ceiling as the Hub skill-package body. */
export const MAX_SKILL_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 2000;
const MAX_EXTRACT_BYTES = 64 * 1024 * 1024;

function limitBytes(maxBytes: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      seen += chunk.length;
      if (seen > maxBytes) cb(new Error("the download is larger than the allowed size"));
      else cb(null, chunk);
    },
  });
}

/** bsdtar `Dec 20 22:08` / `Jan  2  2024`, or GNU `2024-01-02 03:04`. */
const ARCHIVE_MEMBER = /^([a-zA-Z-])\S*\s+.*?\s+(\d+)\s+((?:[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{2}:\d{2}|\d{4}))|(?:\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?))\s+(.+)$/;

/** Undefined when every member is a regular file or directory inside the archive. */
export function unsafeArchiveListing(listing: string): string | undefined {
  const lines = listing.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length > MAX_ARCHIVE_ENTRIES) return "the archive has too many files";
  let total = 0;
  for (const line of lines) {
    const match = ARCHIVE_MEMBER.exec(line);
    if (match === null) return "the archive listing could not be checked";
    const type = match[1] ?? "";
    const size = Number(match[2]);
    const name = match[4] ?? "";
    if (type !== "-" && type !== "d") return "the archive contains a link or a special file";
    if (!Number.isSafeInteger(size) || size < 0) return "the archive listing could not be checked";
    total += size;
    if (total > MAX_EXTRACT_BYTES) return "the archive expands past the allowed size";
    if (memberPathUnsafe(name)) return "the archive contains a path outside its folder";
  }
  return undefined;
}

function memberPathUnsafe(name: string): boolean {
  const norm = name.replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) return true;
  const parts = norm.replace(/\/+$/, "").split("/");
  return parts.some((part) => part === ".." || part === "");
}

/**
 * Turn what the operator typed into something downloadable: a GitHub repo or
 * folder, an npm package, a direct archive (.tgz/.tar.gz) or a single SKILL.md.
 * The source may be anywhere; the dashboard warns the operator about that.
 */
export async function resolveSource(source: string, fetchFn: FetchFn): Promise<Resolved> {
  if (source.startsWith("pkg:")) {
    const id = source.slice(4);
    if (!PACKAGE_ID.test(id)) throw new Error("invalid uploaded package");
    return { kind: "package", id };
  }
  if (source.startsWith("npm:")) return resolveNpm(source.slice(4), fetchFn);
  let u: URL;
  try {
    u = new URL(source);
  } catch {
    throw new Error("the source is not a valid URL");
  }
  if (u.protocol !== "https:") throw new Error("only https sources are supported");
  if (!publicHttpsUrlAllowed(source)) throw new Error("the source address is not allowed: it must not carry a credential or point at a local or private network");
  const parts = u.pathname.split("/").filter(Boolean);
  if (u.hostname === "www.npmjs.com" && parts[0] === "package") return resolveNpm(parts.slice(1).join("/"), fetchFn);
  if (u.hostname === "github.com" && parts.length >= 2) {
    const [owner, repoRaw, kind, ref, ...rest] = parts as [string, string, string?, string?, ...string[]];
    const repo = repoRaw.replace(/\.git$/, "");
    if (!GIT_PART.test(owner) || !GIT_PART.test(repo)) throw new Error("unrecognised GitHub address");
    if (kind === "blob" && ref !== undefined && rest.length > 0) {
      return { kind: "file", url: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${rest.join("/")}` };
    }
    if (kind === undefined || kind === "tree") {
      // The ref is the first path segment; a branch with a slash needs the archive URL instead.
      return { kind: "archive", url: `https://codeload.github.com/${owner}/${repo}/tar.gz/${ref ?? "HEAD"}`, subpath: rest.join("/") };
    }
  }
  if (/\.(tgz|tar\.gz)$/i.test(u.pathname)) return { kind: "archive", url: u.toString(), subpath: "" };
  if (/\.md$/i.test(u.pathname)) return { kind: "file", url: u.toString() };
  throw new Error("unsupported source: use a GitHub repo/folder, npm:<package>, a .tgz/.tar.gz archive or a SKILL.md link");
}

async function resolveNpm(spec: string, fetchFn: FetchFn): Promise<Resolved> {
  const at = spec.lastIndexOf("@");
  const name = at > 0 ? spec.slice(0, at) : spec;
  const version = at > 0 ? spec.slice(at + 1) : "latest";
  if (!NPM_NAME.test(name) || !NPM_VERSION.test(version)) throw new Error("invalid npm package");
  const res = await fetchFn(`https://registry.npmjs.org/${name.replace("/", "%2f")}/${version}`, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`npm registry answered ${res.status}`);
  const meta = (await res.json()) as { dist?: { tarball?: string } };
  const tarball = meta.dist?.tarball;
  if (typeof tarball !== "string" || !tarball.startsWith("https://")) throw new Error("npm registry gave no tarball");
  return { kind: "archive", url: tarball, subpath: "" };
}

const MAX_REDIRECTS = 4;

/** Fetch with every hop checked again: a public address may redirect to a private one. */
async function guardedFetch(url: string, fetchFn: FetchFn, signal: AbortSignal, resolveHost: HostResolver | undefined, pinToResolved: boolean): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!publicHttpsUrlAllowed(current)) throw new Error("the download address is not allowed: it must be https and not point at a local or private network");
    if (resolveHost !== undefined) await assertPublicHost(new URL(current).hostname, resolveHost);
    const res = pinToResolved
      ? await pinningFetch(current, { signal }, resolveHost!)
      : await fetchFn(current, { signal, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (location === null || location === "") throw new Error(`download failed (${res.status})`);
      current = new URL(location, current).toString();
      continue;
    }
    return res;
  }
  throw new Error("download failed (too many redirects)");
}

async function download(url: string, file: string, fetchFn: FetchFn, signal: AbortSignal, resolveHost: HostResolver | undefined, pinToResolved: boolean, maxBytes: number): Promise<number> {
  const res = await guardedFetch(url, fetchFn, signal, resolveHost, pinToResolved);
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`);
  await pipeline(Readable.fromWeb(res.body as never), limitBytes(maxBytes), createWriteStream(file, { mode: 0o600 }));
  return (await stat(file)).size;
}

/** Save an uploaded package and check it against the digest the Hub recorded when it was uploaded. */
async function downloadPackage(id: string, file: string, deps: InstallDeps, maxBytes: number): Promise<number> {
  if (deps.fetchPackage === undefined) throw new Error("this machine cannot download uploaded packages");
  const res = await deps.fetchPackage(id);
  if (!res.ok || !res.body) throw new Error(`package download failed (${res.status})`);
  await pipeline(Readable.fromWeb(res.body as never), limitBytes(maxBytes), createWriteStream(file, { mode: 0o600 }));
  const want = res.headers.get("X-Content-SHA256");
  if (want !== null) {
    const h = createHash("sha256");
    for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
    if (h.digest("hex") !== want.toLowerCase()) throw new Error("the uploaded package is damaged (checksum mismatch)");
  }
  return (await stat(file)).size;
}

/** Refuse an archive whose members include a link, a special file, or a path outside the folder. */
async function assertArchiveSafe(archive: string): Promise<void> {
  const cwd = join(archive, "..");
  let stdout = "";
  try {
    const out = await run("tar", ["-tvzf", basename(archive)], {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    stdout = typeof out === "object" && out !== null && "stdout" in out ? String((out as { stdout: unknown }).stdout) : String(out);
  } catch {
    throw new Error("could not read the archive");
  }
  const problem = unsafeArchiveListing(stdout);
  if (problem !== undefined) throw new Error(problem);
}

/** Remove every symlink (they could point outside) and count files. */
async function sanitize(dir: string): Promise<{ files: number; links: number }> {
  let files = 0;
  let links = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const st = await lstat(p);
    if (st.isSymbolicLink()) {
      await unlink(p);
      links++;
    } else if (st.isDirectory()) {
      const r = await sanitize(p);
      files += r.files;
      links += r.links;
    } else files++;
  }
  return { files, links };
}

async function findSkills(dir: string, depth: number, out: string[] = []): Promise<string[]> {
  if ((await stat(join(dir, "SKILL.md")).catch(() => undefined))?.isFile()) {
    out.push(dir);
    return out; // a skill's own subfolders are part of it
  }
  if (depth === 0) return out;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") await findSkills(join(dir, e.name), depth - 1, out);
  }
  return out;
}

export interface InstallDeps {
  fetchFn?: FetchFn;
  /** Resolves a host name to its addresses, to refuse names that point at a private network. Defaults to the system resolver when no fetchFn is injected. */
  resolveHost?: HostResolver;
  /** Downloads an uploaded package from the Hub; without it a "pkg:" source cannot be used. */
  fetchPackage?: (id: string) => Promise<Response>;
  /** Extracts a .tgz into a directory; defaults to the system `tar`. */
  extract?: (archive: string, into: string) => Promise<void>;
  timeoutMs?: number;
  /** Compressed-byte ceiling. Defaults to the Hub skill-package limit. */
  maxDownloadBytes?: number;
}

/** What one downloaded source holds, extracted and ready to pick from. */
interface Prepared {
  /** Where the skills are searched (the top folder, plus any folder in the link). */
  base: string;
  stage: string;
  bytes: number;
  files: number;
  links: number;
}

// An inspect is followed by one install per chosen skill; keep the download for a while so it is fetched once.
const KEEP_MS = 15 * 60_000;
const cache = new Map<string, { ready: Promise<Prepared>; timer: ReturnType<typeof setTimeout>; work: string }>();

/** Split "<source>#path=<folder>" (a skill inside the source). */
export function splitPick(source: string): { source: string; pick: string } {
  const at = source.indexOf("#path=");
  if (at < 0) return { source, pick: "" };
  let pick = "";
  try {
    pick = decodeURIComponent(source.slice(at + 6));
  } catch {
    throw new Error("invalid skill path");
  }
  const norm = normalize(pick).split(sep).join("/");
  if (pick.length > 512 || norm.startsWith("..") || norm.startsWith("/") || norm.split("/").includes("..") || /^[A-Za-z]:/.test(norm)) throw new Error("invalid skill path");
  return { source: source.slice(0, at), pick: norm === "." ? "" : norm };
}

async function prepare(source: string, deps: InstallDeps): Promise<Prepared> {
  const hit = cache.get(source);
  if (hit !== undefined) return hit.ready;
  const fetchFn: FetchFn = deps.fetchFn ?? ((url, init) => fetch(url, init as RequestInit));
  const maxBytes = deps.maxDownloadBytes !== undefined && deps.maxDownloadBytes > 0 ? deps.maxDownloadBytes : MAX_SKILL_DOWNLOAD_BYTES;
  const resolveHost: HostResolver | undefined = deps.resolveHost ?? (deps.fetchFn === undefined && !privateSourcesAllowed() ? systemResolve : undefined);
  const extract =
    deps.extract ??
    (async (archive, into) =>
      // Relative paths and a cwd: GNU tar on Windows reads "C:\\x" as a remote host.
      void (await run("tar", ["-xzf", relative(into, archive).split(sep).join("/")], { cwd: into, timeout: 600_000, windowsHide: true })));
  const work = await mkdtemp(join(tmpdir(), "superlink-skill-"));
  const forget = (): void => {
    const e = cache.get(source);
    if (e?.work === work) cache.delete(source);
    void rm(work, { recursive: true, force: true }).catch(() => undefined);
  };
  const ready = (async (): Promise<Prepared> => {
    const signal = AbortSignal.timeout(deps.timeoutMs ?? 15 * 60_000);
    const src = await resolveSource(source, fetchFn);
    const stage = join(work, "stage");
    await mkdir(stage);
    let bytes = 0;
    if (src.kind === "package") {
      const archive = join(work, "archive.tgz");
      bytes = await downloadPackage(src.id, archive, deps, maxBytes);
      await assertArchiveSafe(archive);
      try {
        await extract(archive, stage);
      } catch (e) {
        throw new Error(`could not extract the archive${e instanceof Error && "code" in e && (e as { code?: string }).code === "ENOENT" ? " (tar is not installed here)" : ""}`);
      }
      await rm(archive, { force: true });
    } else if (src.kind === "file") {
      const file = join(work, "SKILL.md");
      bytes = await download(src.url, file, fetchFn, signal, resolveHost, deps.fetchFn === undefined && resolveHost !== undefined, maxBytes);
      await cp(file, join(stage, "SKILL.md"));
    } else {
      const archive = join(work, "archive.tgz");
      bytes = await download(src.url, archive, fetchFn, signal, resolveHost, deps.fetchFn === undefined && resolveHost !== undefined, maxBytes);
      await assertArchiveSafe(archive);
      try {
        await extract(archive, stage);
      } catch (e) {
        throw new Error(`could not extract the archive${e instanceof Error && "code" in e && (e as { code?: string }).code === "ENOENT" ? " (tar is not installed here)" : ""}`);
      }
      await rm(archive, { force: true });
    }
    const { files, links } = await sanitize(stage);
    // GitHub and npm archives wrap everything in one top folder.
    let base = stage;
    const top = await readdir(stage, { withFileTypes: true });
    if (top.length === 1 && top[0]!.isDirectory()) base = join(stage, top[0]!.name);
    if (src.kind === "archive" && src.subpath !== "") {
      const sub = normalize(src.subpath);
      if (sub.startsWith("..") || sub.split(sep).includes("..")) throw new Error("invalid folder in the source");
      base = join(base, sub);
      if (!resolve(base).startsWith(resolve(stage) + sep) || !(await stat(base).catch(() => undefined))?.isDirectory()) throw new Error("that folder is not in the archive");
    }
    return { base, stage, bytes, files, links };
  })();
  const timer = setTimeout(forget, KEEP_MS);
  timer.unref?.();
  cache.set(source, { ready, timer, work });
  try {
    return await ready;
  } catch (e) {
    clearTimeout(timer);
    forget();
    throw e;
  }
}

export interface FoundSkill {
  /** Folder inside the source ("" when the source itself is the skill). */
  path: string;
  name: string;
  description: string;
  files: number;
  bytes: number;
}

async function frontMatter(file: string): Promise<{ name: string; description: string }> {
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const end = text.startsWith("---") ? text.indexOf("\n---", 3) : -1;
    const out = { name: "", description: "" };
    if (end > 0) {
      const lines = text.slice(3, end).split("\n");
      for (let i = 0; i < lines.length; i++) {
        const m = /^(name|description):\s*(.*)$/.exec(lines[i]!.trimEnd());
        if (!m) continue;
        let v = m[2]!;
        if (/^[>|][+-]?$/.test(v)) {
          // A YAML block scalar: the value is the indented lines that follow.
          const parts: string[] = [];
          while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!)) parts.push(lines[++i]!.trim());
          v = parts.join(" ");
        }
        out[m[1] as "name" | "description"] = v.replace(/^["']|["']$/g, "").slice(0, 200);
      }
    }
    return out;
  } finally {
    await fh.close();
  }
}

async function measure(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const r = await measure(p);
      files += r.files;
      bytes += r.bytes;
    } else if (e.isFile()) {
      files++;
      bytes += (await stat(p)).size;
    }
  }
  return { files, bytes };
}

const MAX_FOUND = 200;

/**
 * Download `source` (no install) and list the skills in it, so the operator can
 * choose. The JSON fits `maxBytes`; the download is kept briefly for the installs that follow.
 */
export async function inspectSource(source: string, maxBytes: number, deps: InstallDeps = {}): Promise<InstallResult & { content?: string }> {
  try {
    const p = await prepare(splitPick(source).source, deps);
    const dirs = await findSkills(p.base, 4);
    const skills: FoundSkill[] = [];
    for (const d of dirs.slice(0, MAX_FOUND)) {
      const fm = await frontMatter(join(d, "SKILL.md"));
      const m = await measure(d);
      skills.push({ path: relative(p.base, d).split(sep).join("/"), name: fm.name || basename(d), description: fm.description, files: m.files, bytes: m.bytes });
    }
    if (skills.length === 0) return { ok: false, message: "no SKILL.md found in the source" };
    const body = (): string => JSON.stringify({ skills, total: dirs.length, bytes: p.bytes, links: p.links });
    while (body().length > maxBytes && skills.length > 1) skills.pop();
    return { ok: true, message: `${dirs.length} skill(s) found`, content: body() };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message.slice(0, 160) : "inspect failed" };
  }
}

/**
 * Install one skill of `source` as `<root>/<name>`. `#path=<folder>` in the
 * source picks it; without it the source must hold exactly one skill (or one
 * whose folder is called `name`). Nothing in it is ever executed. An archive
 * that contains a link is refused, and an existing skill is never overwritten.
 */
export async function installSkill(source: string, name: string, root: string, deps: InstallDeps = {}): Promise<InstallResult> {
  const absRoot = resolve(root);
  const dest = join(absRoot, name);
  if ((await lstat(dest).catch(() => undefined)) !== undefined) return { ok: false, message: "a skill with that name already exists; delete it first" };
  let created = false;
  try {
    const { source: bare, pick } = splitPick(source);
    const p = await prepare(bare, deps);
    let skillDir: string | undefined;
    if (pick !== "") {
      skillDir = join(p.base, pick);
      if (!resolve(skillDir).startsWith(resolve(p.base) + sep) || !(await stat(join(skillDir, "SKILL.md")).catch(() => undefined))?.isFile()) throw new Error("that skill is not in the source");
    } else {
      const found = await findSkills(p.base, 3);
      if (found.length === 1) skillDir = found[0];
      else if (found.length > 1) {
        skillDir = found.find((d) => basename(d) === name);
        if (skillDir === undefined) {
          const names = found.slice(0, 8).map((d) => basename(d)).join(", ");
          throw new Error(`found ${found.length} skills (${names}${found.length > 8 ? ", …" : ""}); choose which to install`);
        }
      }
    }
    if (skillDir === undefined) throw new Error("no SKILL.md found in the source");
    await mkdir(absRoot, { recursive: true });
    created = true;
    await cp(skillDir, dest, { recursive: true, errorOnExist: true, force: false });
    const m = await measure(dest);
    return { ok: true, message: `installed (${m.files} files, ${(m.bytes / 1024 / 1024).toFixed(1)} MB)` };
  } catch (e) {
    if (created) await rm(dest, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, message: e instanceof Error ? e.message.slice(0, 160) : "install failed" };
  }
}

/** Drop every kept download now (tests). */
export async function clearInstallCache(): Promise<void> {
  for (const [k, v] of cache) {
    clearTimeout(v.timer);
    cache.delete(k);
    await rm(v.work, { recursive: true, force: true }).catch(() => undefined);
  }
}
