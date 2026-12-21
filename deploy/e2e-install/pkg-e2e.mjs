// Stage 7 of the install E2E: the "upload skills" path through the real services, no mocks.
//   admin dashboard (BFF) -> Hub (real PostgreSQL) -> owner and peer download -> the plugin's own inspect/install.
// Everything is read from the files the wizard wrote; nothing is typed or exported by hand. Prints PASS/FAIL lines.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { ADMIN_DIR, PEER_DIR, PLUGIN_DIST, HUB = "http://127.0.0.1:8080", DASH = "http://127.0.0.1:8088" } = process.env;
const imp = (p) => import(pathToFileURL(join(PLUGIN_DIST, p)).href);
const { HubClient, HubError } = await imp("hub-client/client.js");
const { inspectSource, installSkill, clearInstallCache } = await imp("inventory/install.js");
const { PeerIdentityStore } = await imp("peer/identity.js");

let failed = 0;
const ok = (d) => console.log(`PASS  ${d}`);
const bad = (d, why) => { failed = 1; console.log(`FAIL  ${d}${why ? " :: " + why : ""}`); };
const check = (d, cond, why) => (cond ? ok(d) : bad(d, why));
const sha = (b) => createHash("sha256").update(b).digest("hex");

// ---- fixtures: a repo-like folder with three skills, one symlink and junk
const work = mkdtempSync(join(tmpdir(), "pkg-e2e-"));
const top = join(work, "pack");
for (const [p, body] of Object.entries({
  "skills/alpha/SKILL.md": "---\nname: alpha\ndescription: first skill\n---\nalpha body\n",
  "skills/alpha/scripts/run.sh": "#!/bin/sh\necho alpha\n",
  "skills/beta/SKILL.md": "---\nname: beta\ndescription: second skill\n---\nbeta body\n",
  "tools/gamma/SKILL.md": "---\nname: gamma\ndescription: third skill\n---\n",
  ".git/config": "[core]\n",
  "node_modules/x/index.js": "x",
})) { mkdirSync(join(top, p, ".."), { recursive: true }); writeFileSync(join(top, p), body); }
symlinkSync("/etc", join(top, "escape"));
execFileSync("tar", ["-czf", join(work, "pack.tgz"), "-C", work, "pack"]);
execFileSync("zip", ["-qry", join(work, "pack.zip"), "pack"], { cwd: work });
writeFileSync(join(work, "legacy.rar"), Buffer.concat([Buffer.from("Rar!\x1a\x07\x01\x00"), Buffer.alloc(64)]));

// ---- admin signs in to the dashboard exactly like the browser does
const user = readFileSync(join(ADMIN_DIR, "dashboard.env"), "utf8").match(/^DASH_ADMIN_USER=(.*)$/m)?.[1]?.trim() || "admin";
const password = readFileSync(join(ADMIN_DIR, "dashboard-password.txt"), "utf8").trim();
const login = await fetch(`${DASH}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: DASH }, body: JSON.stringify({ username: user, password }) });
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const csrf = (await login.json().catch(() => ({}))).csrf || "";
check("admin signs in to the dashboard", login.ok && cookie !== "" && csrf !== "", `status ${login.status}`);
const dash = (path, body, type) => fetch(`${DASH}/api/${path}`, { method: "POST", headers: { "Content-Type": type || "application/json", Origin: DASH, Cookie: cookie, "X-CSRF-Token": csrf }, body });
const upload = async (file) => { const r = await dash("hub/skill-packages", readFileSync(join(work, file)), "application/octet-stream"); return { status: r.status, body: await r.json().catch(() => ({})) }; };

// ---- upload a tgz and a zip
const t = await upload("pack.tgz");
check("a tgz is accepted and becomes a pkg: source", t.status === 200 && /^pkg:skp_[0-9A-HJKMNP-TV-Z]{26}$/.test(t.body.source ?? ""), `${t.status} ${JSON.stringify(t.body)}`);
check("the symlink was dropped and counted, .git and node_modules left out", t.body.skippedLinks === 1 && t.body.files === 4, JSON.stringify(t.body));
const z = await upload("pack.zip");
check("a zip is accepted too", z.status === 200 && /^pkg:skp_/.test(z.body.source ?? ""), `${z.status} ${JSON.stringify(z.body)}`);
const r = await upload("legacy.rar");
check("a rar is refused with a hint to convert it", r.status === 400 && /zip/i.test(r.body.error ?? r.body.title ?? ""), `${r.status} ${JSON.stringify(r.body)}`);
const noAuth = await fetch(`${DASH}/api/hub/skill-packages`, { method: "POST", headers: { Origin: DASH }, body: "x" });
check("an upload without a session is refused", noAuth.status === 401, String(noAuth.status));
if (failed) process.exit(1);

// ---- the owner downloads it with the bearer and the plugin inspects/installs from it
const bearer = readFileSync(join(ADMIN_DIR, "owner-token"), "utf8").trim();
const owner = new HubClient({ baseUrl: HUB, bearer });
const id = t.body.source.slice(4);
const ownerFetch = (i) => owner.downloadSkillPackage(i);
const dl = await ownerFetch(id);
const bytes = Buffer.from(await dl.arrayBuffer());
check("the owner gets the stored bytes, with a matching digest header", dl.headers.get("X-Content-SHA256") === sha(bytes) && bytes.length === t.body.packed, `${bytes.length} vs ${t.body.packed}`);

clearInstallCache();
const scan = await inspectSource(t.body.source, 64000, { fetchPackage: ownerFetch });
const skills = scan.ok ? JSON.parse(scan.content).skills : [];
const found = skills.map((s) => s.name).sort();
check("inspect lists the three skills in the package", found.join() === "alpha,beta,gamma", scan.message + " " + found.join());
const root = mkdtempSync(join(tmpdir(), "pkg-root-"));
const alphaPath = skills.find((s) => s.name === "alpha")?.path ?? "";
const inst = await installSkill(`${t.body.source}#path=${alphaPath}`, "alpha", root, { fetchPackage: ownerFetch });
check("only the chosen skill is installed", inst.ok && existsSync(join(root, "alpha", "SKILL.md")) && existsSync(join(root, "alpha", "scripts", "run.sh")) && !existsSync(join(root, "beta")) && !existsSync(join(root, "alpha", "..", "escape")), inst.message);

// ---- the paired peer downloads it with its own signature; an unsigned or other-peer request cannot
const store = new PeerIdentityStore(PEER_DIR);
const meta = store.loadMetadata();
const kp = store.loadKeyPair();
check("the peer has its pairing identity from the installer", !!meta && !!kp);
if (meta && kp) {
  const pdl = await owner.downloadPeerSkillPackage({ peerId: meta.peerId, privateKey: kp.privateKey, id });
  const pbytes = Buffer.from(await pdl.arrayBuffer());
  check("a paired peer downloads the same package, signed", sha(pbytes) === sha(bytes));
  const anon = await fetch(`${HUB}/v1/peer/skill-packages/${id}`);
  check("an unsigned download is refused", anon.status === 401, String(anon.status));
  const nobearer = await fetch(`${HUB}/v1/skill-packages/${id}`);
  check("an anonymous owner download is refused", nobearer.status === 401, String(nobearer.status));
  const missing = await owner.downloadSkillPackage("skp_00000000000000000000000000").then(() => 200, (e) => (e instanceof HubError ? e.status : -1));
  check("an unknown package is a 404", missing === 404, String(missing));
}

// ---- a skill command can only point at a package that exists for this owner
const peers = await (await fetch(`${DASH}/api/hub/peers`, { headers: { Cookie: cookie } })).json().catch(() => ({}));
const peerId = meta?.peerId ?? peers.peers?.[0]?.id ?? "";
// The Hub only queues a command for an agent the peer has reported; the fake OpenClaw has none, so report one as the peer.
if (meta && kp) await owner.reportPeerAgents({ peerId: meta.peerId, privateKey: kp.privateKey, runtime: "openclaw", agents: [{ id: "e2e-main", name: "E2E main", runtime: "openclaw" }] });
const cmd = (content) => dash("hub/skills", JSON.stringify({ peerId, agentId: "e2e-main", op: "inspect", skill: "scan", content })).then(async (x) => ({ status: x.status, body: await x.json().catch(() => ({})) }));
const good = await cmd(t.body.source);
check("the dashboard queues an inspect of the uploaded package", good.status >= 200 && good.status < 300, `${good.status} ${JSON.stringify(good.body)}`);
const ghost = await cmd("pkg:skp_00000000000000000000000000");
check("a command for a package that does not exist is refused (400, before anything is queued)", ghost.status === 400, `${ghost.status} ${JSON.stringify(ghost.body)}`);

process.exit(failed);
