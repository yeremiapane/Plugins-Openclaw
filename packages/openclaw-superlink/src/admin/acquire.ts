// Where `superlink-admin setup` gets its Go binaries: a folder you already have, a verified release, or source it builds.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export const DEFAULT_REPO = "yeremiapane/Plugins-Openclaw";

export type FetchBytes = (url: string) => Promise<Uint8Array>;

export const defaultFetch: FetchBytes = async (url) => {
  if (!url.startsWith("https://")) throw new Error("refusing a non-https download");
  const r = await fetch(url, { redirect: "follow" });
  if (!r.ok) throw new Error(`download failed (${r.status}): ${url}`);
  return new Uint8Array(await r.arrayBuffer());
};

export const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/** Look the file up in a `sha256sum` listing and compare; throws on a missing entry or a mismatch. */
export function verifyAgainstSums(file: string, data: Uint8Array, sums: string): void {
  const line = sums.split(/\r?\n/).map((l) => /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(l.trim())).find((m) => m?.[2] === file);
  if (!line?.[1]) throw new Error(`${file} is not listed in SHA256SUMS`);
  if (line[1].toLowerCase() !== sha256Hex(data)) throw new Error(`checksum mismatch for ${file}; refusing to use it`);
}

export function releaseAssetName(tag: string, platform: NodeJS.Platform, arch: string): string {
  const os = platform === "win32" ? "windows" : platform;
  const a = arch === "x64" ? "amd64" : arch;
  if (!["linux", "darwin", "windows"].includes(os) || !["amd64", "arm64"].includes(a)) throw new Error(`no release build for ${platform}/${arch}`);
  return `superlink-${tag}-${os}-${a}.${os === "windows" ? "zip" : "tar.gz"}`;
}

function extract(archive: string, into: string): void {
  // bsdtar (Windows 10+, macOS) reads both formats; GNU tar reads tar.gz. Neither writes outside `into`.
  const r = spawnSync("tar", ["-xf", archive, "-C", into], { encoding: "utf8", windowsHide: true });
  if (r.error || r.status !== 0) throw new Error(`could not extract the archive: ${String(r.stderr ?? r.error).slice(0, 200)}`);
}

function findDirWith(root: string, file: string): string | undefined {
  if (existsSync(join(root, file))) return root;
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.isDirectory()) {
      const f = findDirWith(join(root, e.name), file);
      if (f) return f;
    }
  }
  return undefined;
}

export interface ReleaseParams {
  repo?: string;
  tag: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchBytes?: FetchBytes;
}

/** Download the release archive, verify it against SHA256SUMS, extract it, and return the folder holding the binaries. */
const RELEASE_TAG = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const REPO_NAME = /^(?!\.+\/)[A-Za-z0-9._-]{1,100}\/(?!\.+$)[A-Za-z0-9._-]{1,100}$/;

export async function acquireRelease(p: ReleaseParams): Promise<string> {
  // The tag and repo go straight into a download path: keep them from moving it.
  if (!RELEASE_TAG.test(p.tag)) throw new Error("the release tag must look like v1.2.3");
  if (p.repo !== undefined && !REPO_NAME.test(p.repo)) throw new Error("the repository must look like owner/name");
  const f = p.fetchBytes ?? defaultFetch;
  const name = releaseAssetName(p.tag, p.platform ?? process.platform, p.arch ?? process.arch);
  const base = `https://github.com/${p.repo ?? DEFAULT_REPO}/releases/download/${p.tag}`;
  const [archive, sums] = await Promise.all([f(`${base}/${name}`), f(`${base}/SHA256SUMS`)]);
  verifyAgainstSums(name, archive, Buffer.from(sums).toString("utf8"));
  const work = mkdtempSync(join(tmpdir(), "superlink-rel-"));
  const file = join(work, name);
  writeFileSync(file, archive);
  const out = join(work, "x");
  mkdirSync(out);
  extract(file, out);
  const exe = (p.platform ?? process.platform) === "win32" ? ".exe" : "";
  const dir = findDirWith(out, `superlink-hub${exe}`);
  if (!dir) throw new Error("the release archive does not contain superlink-hub");
  return dir;
}

export interface SourceParams {
  /** A checkout you already have (and may have modified). */
  sourceDir?: string;
  /** Otherwise: tag, branch or commit to download. A full 40-hex commit is the only immutable choice. */
  ref?: string;
  repo?: string;
  /** Optional pin of the downloaded tarball. */
  tarballSha256?: string;
  platform?: NodeJS.Platform;
  fetchBytes?: FetchBytes;
  /** Where the built binaries go. */
  outDir: string;
  /** Include the peer console binary. */
  withPeerConsole?: boolean;
}

export const BUILD_TARGETS = [
  { name: "superlink-hub", cwd: "apps/hub", pkg: "./cmd/superlink-hub" },
  { name: "superlink-dashboard", cwd: "apps/dashboard", pkg: "." },
] as const;

/** Build the Go binaries from a checkout (downloading one when `ref` is given) with the local Go toolchain. */
export async function acquireSource(p: SourceParams): Promise<string> {
  const goVer = spawnSync("go", ["version"], { encoding: "utf8", windowsHide: true });
  if (goVer.error || goVer.status !== 0) throw new Error("building from source needs Go installed (https://go.dev/dl); or use --release-tag / --bin-dir");
  let root = p.sourceDir;
  if (!root) {
    if (!p.ref) throw new Error("give --source-dir or --ref");
    const data = await (p.fetchBytes ?? defaultFetch)(`https://codeload.github.com/${p.repo ?? DEFAULT_REPO}/tar.gz/${encodeURIComponent(p.ref)}`);
    if (p.tarballSha256 && sha256Hex(data).toLowerCase() !== p.tarballSha256.toLowerCase()) throw new Error("source tarball does not match --source-sha256; refusing to build it");
    const work = mkdtempSync(join(tmpdir(), "superlink-src-"));
    const file = join(work, "src.tar.gz");
    writeFileSync(file, data);
    const out = join(work, "x");
    mkdirSync(out);
    extract(file, out);
    root = findDirWith(out, "go.work");
    if (!root) throw new Error("the source archive has no go.work");
  }
  const exe = (p.platform ?? process.platform) === "win32" ? ".exe" : "";
  mkdirSync(p.outDir, { recursive: true });
  const targets: { name: string; cwd: string; pkg: string }[] = [...BUILD_TARGETS];
  if (p.withPeerConsole) targets.push({ name: "superlink-peerconsole", cwd: "apps/peerconsole", pkg: "." });
  for (const t of targets) {
    if (!existsSync(join(root, t.cwd))) {
      if (t.name === "superlink-peerconsole") continue;
      throw new Error(`${t.cwd} not found in the source`);
    }
    const r = spawnSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", join(p.outDir, t.name + exe), t.pkg], {
      cwd: join(root, t.cwd),
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, CGO_ENABLED: "0" },
    });
    if (r.error || r.status !== 0) throw new Error(`go build ${t.name} failed: ${String(r.stderr ?? r.error).slice(0, 300)}`);
  }
  return p.outDir;
}
