import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearInstallCache, inspectSource, installSkill, resolveSource, unsafeArchiveListing, type FetchFn } from "./install.js";
import { beforeEach } from "node:test";

beforeEach(() => clearInstallCache());

const hasTar = (() => {
  try {
    execFileSync("tar", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

async function repoTarball(layout: Record<string, string>, withLink = false): Promise<Buffer> {
  const d = await mkdtemp(join(tmpdir(), "sl-src-"));
  const top = join(d, "repo-main");
  for (const [p, body] of Object.entries(layout)) {
    await mkdir(join(top, p, ".."), { recursive: true });
    await writeFile(join(top, p), body);
  }
  if (withLink) await symlink("/etc", join(top, "escape")).catch(() => undefined);
  const out = join(d, "r.tgz");
  execFileSync("tar", ["-czf", "r.tgz", "repo-main"], { cwd: d });
  const buf = await readFile(out);
  await rm(d, { recursive: true, force: true });
  return buf;
}

const serve = (body: Buffer, seen: string[]): FetchFn => async (url) => {
  seen.push(url);
  return new Response(body, { status: 200 });
};

test("resolveSource maps GitHub, npm and plain links", async () => {
  const never: FetchFn = async () => new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/x/-/x-1.0.0.tgz" } }));
  assert.deepEqual(await resolveSource("https://github.com/o/r", never), { kind: "archive", url: "https://codeload.github.com/o/r/tar.gz/HEAD", subpath: "" });
  assert.deepEqual(await resolveSource("https://github.com/o/r/tree/main/skills/pdf", never), {
    kind: "archive",
    url: "https://codeload.github.com/o/r/tar.gz/main",
    subpath: "skills/pdf",
  });
  assert.deepEqual(await resolveSource("https://github.com/o/r/blob/main/a/SKILL.md", never), { kind: "file", url: "https://raw.githubusercontent.com/o/r/main/a/SKILL.md" });
  assert.equal((await resolveSource("npm:x@1.0.0", never)).kind, "archive");
  await assert.rejects(resolveSource("npm:../evil", never));
  await assert.rejects(resolveSource("https://example.com/page", never));
  await assert.rejects(resolveSource("ftp://example.com/a.tgz", never));
});

test("installs a multi-folder skill from a repo archive, skips symlinks, never overwrites", { skip: !hasTar }, async () => {
  const root = await mkdtemp(join(tmpdir(), "sl-root-"));
  const tgz = await repoTarball(
    {
      "skills/pdf/SKILL.md": "---\nname: pdf\n---\nbody",
      "skills/pdf/scripts/run.py": "print(1)",
      "skills/pdf/refs/deep/a.md": "a",
      "skills/other/SKILL.md": "---\nname: other\n---\n",
    },
  );
  const seen: string[] = [];
  const r = await installSkill("https://github.com/o/r/tree/main/skills/pdf", "pdf", root, { fetchFn: serve(tgz, seen) });
  assert.equal(r.ok, true, r.message);
  assert.equal(seen[0], "https://codeload.github.com/o/r/tar.gz/main");
  assert.ok(existsSync(join(root, "pdf", "scripts", "run.py")));
  assert.ok(existsSync(join(root, "pdf", "refs", "deep", "a.md")));
  assert.ok(!existsSync(join(root, "other")));
  const again = await installSkill("https://github.com/o/r/tree/main/skills/pdf", "pdf", root, { fetchFn: serve(tgz, []) });
  assert.equal(again.ok, false);
  assert.match(again.message, /already exists/);
  await rm(root, { recursive: true, force: true });
});

test("several skills in one repo need a folder link unless one matches the name", { skip: !hasTar }, async () => {
  const root = await mkdtemp(join(tmpdir(), "sl-root-"));
  const tgz = await repoTarball({ "a/SKILL.md": "---\nname: a\n---\n", "b/SKILL.md": "---\nname: b\n---\n" });
  const amb = await installSkill("https://github.com/o/r", "zzz", root, { fetchFn: serve(tgz, []) });
  assert.equal(amb.ok, false);
  assert.match(amb.message, /found 2 skills/);
  assert.deepEqual(await readdir(root), []);
  const pick = await installSkill("https://github.com/o/r", "b", root, { fetchFn: serve(tgz, []) });
  assert.equal(pick.ok, true, pick.message);
  await rm(root, { recursive: true, force: true });
});

test("a single SKILL.md link installs one file; a failed download leaves nothing behind", async () => {
  const root = await mkdtemp(join(tmpdir(), "sl-root-"));
  const ok = await installSkill("https://example.com/x/SKILL.md", "solo", root, { fetchFn: async () => new Response("---\nname: solo\n---\n") });
  assert.equal(ok.ok, true, ok.message);
  assert.ok(existsSync(join(root, "solo", "SKILL.md")));
  const bad = await installSkill("https://example.com/y/SKILL.md", "gone", root, { fetchFn: async () => new Response("no", { status: 404 }) });
  assert.equal(bad.ok, false);
  assert.ok(!existsSync(join(root, "gone")));
  await rm(root, { recursive: true, force: true });
});

test("inspect lists every skill with details, and install picks one by path", { skip: !hasTar }, async () => {
  const root = await mkdtemp(join(tmpdir(), "sl-root-"));
  const tgz = await repoTarball({
    "skills/pdf/SKILL.md": "---\nname: pdf\ndescription: Make PDFs\n---\nbody",
    "skills/pdf/scripts/run.py": "print(1)",
    "skills/docx/SKILL.md": "---\nname: docx\ndescription: >\n  Word files\n  and more\n---\n",
    "README.md": "hi",
  });
  const seen: string[] = [];
  const f = serve(tgz, seen);
  const src = "https://github.com/o/r";
  const found = await inspectSource(src, 100_000, { fetchFn: f });
  assert.equal(found.ok, true, found.message);
  const body = JSON.parse(found.content!) as { skills: { path: string; name: string; description: string; files: number }[]; total: number };
  assert.equal(body.total, 2);
  const pdf = body.skills.find((s) => s.name === "pdf")!;
  assert.equal(pdf.path, "skills/pdf");
  assert.equal(pdf.description, "Make PDFs");
  assert.equal(pdf.files, 2);
  assert.equal(body.skills.find((s) => s.name === "docx")!.description, "Word files and more");

  // Installing two of them reuses the one download.
  const a = await installSkill(`${src}#path=${encodeURI("skills/pdf")}`, "pdf", root, { fetchFn: f });
  const b = await installSkill(`${src}#path=skills/docx`, "word", root, { fetchFn: f });
  assert.equal(a.ok, true, a.message);
  assert.equal(b.ok, true, b.message);
  assert.equal(seen.length, 1, "downloaded once");
  assert.ok(existsSync(join(root, "pdf", "scripts", "run.py")));
  assert.ok(existsSync(join(root, "word", "SKILL.md")));
  const bad = await installSkill(`${src}#path=../..`, "x", root, { fetchFn: f });
  assert.equal(bad.ok, false);
  const missing = await installSkill(`${src}#path=nope`, "y", root, { fetchFn: f });
  assert.equal(missing.ok, false);
  assert.ok(!existsSync(join(root, "x")) && !existsSync(join(root, "y")));
  await rm(root, { recursive: true, force: true });
});

test("inspect shrinks its answer to the size the Hub allows", { skip: !hasTar }, async () => {
  const layout: Record<string, string> = {};
  for (let i = 0; i < 40; i++) layout[`s/k${i}/SKILL.md`] = `---\nname: k${i}\ndescription: ${"d".repeat(150)}\n---\n`;
  const tgz = await repoTarball(layout);
  const r = await inspectSource("https://github.com/o/big", 3000, { fetchFn: serve(tgz, []) });
  assert.equal(r.ok, true);
  assert.ok(r.content!.length <= 3000);
  assert.equal((JSON.parse(r.content!) as { total: number }).total, 40);
});

const PKG = "skp_01J9ZZZZZZZZZZZZZZZZZZZZZZ";

/** A fake Hub download: the bytes plus the digest header the real Hub sends. */
const hubPackage = (body: Buffer, digest = createHash("sha256").update(body).digest("hex"), seen: string[] = []) => async (id: string): Promise<Response> => {
  seen.push(id);
  return new Response(body, { status: 200, headers: { "X-Content-SHA256": digest } });
};

test("resolveSource understands an uploaded package and refuses a malformed id", async () => {
  const never: FetchFn = async () => new Response("no");
  assert.deepEqual(await resolveSource(`pkg:${PKG}`, never), { kind: "package", id: PKG });
  await assert.rejects(resolveSource("pkg:../../etc/passwd", never));
  await assert.rejects(resolveSource("pkg:skp_short", never));
});

test("an uploaded package is listed, then one chosen skill installs from it with a single download", { skip: !hasTar }, async () => {
  const root = await mkdtemp(join(tmpdir(), "sl-root-"));
  const tgz = await repoTarball({
    "skills/pdf/SKILL.md": "---\nname: pdf\ndescription: read pdfs\n---\nbody",
    "skills/pdf/run.py": "print(1)",
    "skills/other/SKILL.md": "---\nname: other\n---\n",
  });
  const downloads: string[] = [];
  const deps = { fetchPackage: hubPackage(tgz, undefined, downloads) };
  const scan = await inspectSource(`pkg:${PKG}`, 64_000, deps);
  assert.equal(scan.ok, true, scan.message);
  const found = (JSON.parse(scan.content ?? "{}") as { skills: { path: string; name: string }[] }).skills;
  assert.deepEqual(found.map((x) => x.name).sort(), ["other", "pdf"]);
  const r = await installSkill(`pkg:${PKG}#path=skills/pdf`, "pdf", root, deps);
  assert.equal(r.ok, true, r.message);
  assert.equal(await readFile(join(root, "pdf", "run.py"), "utf8"), "print(1)");
  assert.equal(existsSync(join(root, "other")), false, "only the chosen skill is copied");
  assert.deepEqual(downloads, [PKG], "the inspect and the install share one download");
});

test("a package whose bytes do not match the Hub's digest is refused and leaves nothing behind", { skip: !hasTar }, async () => {
  const root = await mkdtemp(join(tmpdir(), "sl-root-"));
  const tgz = await repoTarball({ "skills/pdf/SKILL.md": "---\nname: pdf\n---\n" });
  const r = await installSkill(`pkg:${PKG}`, "pdf", root, { fetchPackage: hubPackage(tgz, "0".repeat(64)) });
  assert.equal(r.ok, false);
  assert.match(r.message, /damaged|checksum/);
  assert.deepEqual(await readdir(root), []);
});

test("a machine without package support says so instead of fetching from anywhere else", async () => {
  const root = await mkdtemp(join(tmpdir(), "sl-root-"));
  let touched = false;
  const r = await installSkill(`pkg:${PKG}`, "pdf", root, { fetchFn: async () => { touched = true; return new Response("x"); } });
  assert.equal(r.ok, false);
  assert.match(r.message, /cannot download uploaded packages/);
  assert.equal(touched, false);
});

test("a failed package download is reported, not thrown", async () => {
  const root = await mkdtemp(join(tmpdir(), "sl-root-"));
  const r = await installSkill(`pkg:${PKG}`, "pdf", root, { fetchPackage: async () => new Response("gone", { status: 404 }) });
  assert.equal(r.ok, false);
  assert.match(r.message, /404/);
});

test("a skill source must be https and must not point at a private network", async () => {
  const never: FetchFn = async () => { throw new Error("must not fetch"); };
  for (const src of ["http://example.com/x.tgz", "https://127.0.0.1/x.tgz", "https://10.0.0.5/SKILL.md", "https://169.254.169.254/x.md", "https://user:pw@example.com/x.tgz", "https://intranet/x.tgz"]) {
    await assert.rejects(resolveSource(src, never), /not allowed|only https/, src);
  }
});

test("a redirect to a private address is refused, and a name that resolves to one too", async () => {
  const root = await mkdtemp(join(tmpdir(), "sl-guard-"));
  clearInstallCache();
  const seen: string[] = [];
  const redirecting: FetchFn = async (url, init) => {
    seen.push(url);
    assert.equal(init?.redirect, "manual");
    return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data/" } });
  };
  const r = await installSkill("https://example.com/redir/SKILL.md", "redir", root, { fetchFn: redirecting });
  assert.equal(r.ok, false);
  assert.match(r.message, /not allowed/);
  assert.deepEqual(seen, ["https://example.com/redir/SKILL.md"]);

  clearInstallCache();
  const fetched: string[] = [];
  const rebinding = await installSkill("https://rebind.example.com/x/SKILL.md", "rebind", root, {
    fetchFn: async (url) => { fetched.push(url); return new Response("---\nname: rebind\n---\n"); },
    resolveHost: async () => ["10.0.0.9"],
  });
  assert.equal(rebinding.ok, false);
  assert.match(rebinding.message, /private or local/);
  assert.deepEqual(fetched, []);
  await rm(root, { recursive: true, force: true });
});

test("archive listings refuse links, paths outside the folder, and an expansion past the cap", () => {
  assert.equal(unsafeArchiveListing("-rw-rw-rw-  0 0      0           4 Dec 20 22:08 a.txt\n"), undefined);
  assert.equal(unsafeArchiveListing("-rw-r--r-- owner/group 12 2024-01-02 03:04 skills/pdf/SKILL.md\n"), undefined);
  assert.match(unsafeArchiveListing("lrwxrwxrwx  0 0      0           0 Dec 20 22:08 escape -> /etc\n") ?? "", /link/);
  assert.match(unsafeArchiveListing("-rw-r--r--  0 0      0           4 Dec 20 22:08 ../outside.txt\n") ?? "", /outside/);
  assert.match(unsafeArchiveListing(`-rw-r--r--  0 0      0           ${64 * 1024 * 1024 + 1} Dec 20 22:08 big.bin\n`) ?? "", /expands/);
});

test("a download larger than the cap is refused", async () => {
  const root = await mkdtemp(join(tmpdir(), "sl-cap-"));
  const r = await installSkill("https://example.com/cap/SKILL.md", "cap", root, {
    fetchFn: async () => new Response("x".repeat(32)),
    maxDownloadBytes: 8,
  });
  assert.equal(r.ok, false);
  assert.match(r.message, /larger than the allowed size/);
  await rm(root, { recursive: true, force: true });
});
