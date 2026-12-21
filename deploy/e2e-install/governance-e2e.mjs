// Stage 10 of the install E2E: AI governance on a real Hub with real PostgreSQL (migration 0029).
//   phase "before": per-link policy, approved lists and drift, audit search and masking; then it ages some rows with psql
//   (the shell restarts the Hub, which applies the retention policy at start)
//   phase "after":  retention deleted the old audit row and redacted old message text, and left a trail
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { ADMIN_DIR, PEER_DIR, PEER2_DIR, PEER_HOME, PLUGIN_DIST, DB_URL, HUB = "http://127.0.0.1:8080", DASH = "http://127.0.0.1:8088" } = process.env;
const phase = process.argv[2];
const STATE = "/tmp/gov-state.json";
const imp = (p) => import(pathToFileURL(join(PLUGIN_DIST, p)).href);
const { HubClient, HubError } = await imp("hub-client/client.js");
const { PeerIdentityStore } = await imp("peer/identity.js");

let failed = 0;
const ok = (d) => console.log(`PASS  ${d}`);
const bad = (d, why) => { failed = 1; console.log(`FAIL  ${d}${why ? " :: " + why : ""}`); };
const check = (d, cond, why) => (cond ? ok(d) : bad(d, why));
const status = (p) => p.then(() => 200, (e) => (e instanceof HubError ? e.status : -1));
const failure = (p) => p.then(() => null, (e) => (e instanceof HubError ? e : null));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The DB URL carries a password: it goes to psql as an argument and is never printed.
const sql = (text) => {
  const r = spawnSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-tA", "-c", text], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("psql failed: " + String(r.stderr).replace(DB_URL, "<url>").slice(0, 300));
  return r.stdout.trim();
};

const user = readFileSync(join(ADMIN_DIR, "dashboard.env"), "utf8").match(/^DASH_ADMIN_USER=(.*)$/m)?.[1]?.trim() || "admin";
const password = readFileSync(join(ADMIN_DIR, "dashboard-password.txt"), "utf8").trim();
const login = await fetch(`${DASH}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: DASH }, body: JSON.stringify({ username: user, password }) });
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const csrf = (await login.json().catch(() => ({}))).csrf || "";
check("admin signs in to the dashboard", login.ok && cookie !== "" && csrf !== "", `status ${login.status}`);
const get = async (path) => { const r = await fetch(`${DASH}${path}`, { headers: { Cookie: cookie } }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const post = async (path, body, session = true) => {
  const h = { "Content-Type": "application/json", Origin: DASH, ...(session ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}) };
  const r = await fetch(`${DASH}${path}`, { method: "POST", headers: h, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

if (phase === "after") {
  const st = JSON.parse(readFileSync(STATE, "utf8"));
  check("the old audit row is gone after the restart sweep", sql(`SELECT count(*) FROM audit_events WHERE id='e2e_old_audit'`) === "0");
  check("a recent audit row is kept", sql(`SELECT count(*) FROM audit_events WHERE id='e2e_new_audit'`) === "1");
  check("the purge left an audit line of its own", Number(sql(`SELECT count(*) FROM audit_events WHERE action='retention.audit'`)) >= 1);
  check("old text of a closed conversation was replaced by the marker", sql(`SELECT count(*) FROM messages WHERE conversation_id='${st.closed}' AND body_json->>'text' <> '[removed by the retention policy]'`) === "0");
  check("the conversation itself is still there", sql(`SELECT count(*) FROM conversations WHERE id='${st.closed}'`) === "1");
  check("an open conversation keeps its text", Number(sql(`SELECT count(*) FROM messages WHERE conversation_id='${st.open}' AND body_json->>'text' = '[removed by the retention policy]'`)) === 0);
  check("the message purge left an audit line", Number(sql(`SELECT count(*) FROM audit_events WHERE action='retention.messages'`)) >= 1);
  const gov = await get("/api/hub/governance");
  check("the saved governance survived the restart", gov.status === 200 && gov.body.auditRetentionDays === 90 && gov.body.messageRetentionDays === 30, JSON.stringify(gov.body));
  process.exit(failed);
}

const s1 = new PeerIdentityStore(PEER_DIR);
const s2 = new PeerIdentityStore(PEER2_DIR);
const m1 = s1.loadMetadata(), k1 = s1.loadKeyPair(), m2 = s2.loadMetadata(), k2 = s2.loadKeyPair();
check("both peers have a pairing identity", !!m1 && !!k1 && !!m2 && !!k2);
if (!m1 || !k1 || !m2 || !k2) process.exit(1);
const hub = new HubClient({ baseUrl: HUB });
const as1 = { peerId: m1.peerId, privateKey: k1.privateKey };
const cli = (home, args) => {
  const r = spawnSync("superlink", args, { env: { ...process.env, HOME: home, SUPERLINK_ALLOW_INSECURE_HUB: "1" }, encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
};
const answered = async (conversationId) => { for (let i = 0; i < 60; i++) { const r = await hub.peerLinkMessages({ ...as1, conversationId }); if (r.messages.some((m) => m.kind === "ANSWER")) return true; await sleep(1500); } return false; };

// ---- a link to put limits on
const set = await post("/api/hub/links", { peerA: m1.peerId, peerB: m2.peerId, direction: "both" });
check("the admin links the two peers", set.status < 300, JSON.stringify(set.body));
const link = ((await get("/api/hub/links")).body.links ?? [])[0];
check("a new link has no limits", !!link?.id && JSON.stringify(link.policy?.allowedMimeTypes ?? []) === "[]" && !link.policy?.maxQuestionBytes, JSON.stringify(link));
const policyPath = `/api/hub/links/${link.id}/policy`;
check("a policy needs a dashboard session", (await post(policyPath, { policy: { maxMessagesPerHour: 5 } }, false)).status === 401);
check("a question limit under 64 bytes is refused", (await post(policyPath, { policy: { maxQuestionBytes: 10 } })).status === 400);
check("an unknown time zone is refused", (await post(policyPath, { policy: { activeHours: { start: "08:00", end: "18:00", timezone: "Mars/Olympus" } } })).status === 400);
check("a malformed link id is refused with 400", (await post("/api/hub/links/lnk_missing/policy", { policy: { maxMessagesPerHour: 5 } })).status === 400);
check("a policy for a link that does not exist is a 404", (await post("/api/hub/links/lnk_0123456789abcdef01234567/policy", { policy: { maxMessagesPerHour: 5 } })).status === 404);

// ---- question size
check("the admin limits questions to 100 bytes", (await post(policyPath, { policy: { maxQuestionBytes: 100 } })).status < 300);
check("the link list shows the limit", ((await get("/api/hub/links")).body.links ?? [])[0]?.policy?.maxQuestionBytes === 100);
const long = await failure(hub.peerLinkAsk({ ...as1, toPeerId: m2.peerId, question: "x".repeat(300) }));
check("a question over the limit is refused with 403 and the admin's reason", long?.status === 403 && /longer than this link allows/.test(long.detail ?? ""), JSON.stringify(long && { s: long.status, d: long.detail }));
const longCli = cli(PEER_HOME, ["ask", m2.peerId, "y".repeat(300), "--wait", "5"]);
check("the CLI shows the reason", longCli.code === 1 && /policy for this link refused it: the question is longer/.test(longCli.err), JSON.stringify(longCli));
const shortCli = cli(PEER_HOME, ["ask", m2.peerId, "short one", "--wait", "90"]);
check("a short question still goes through", shortCli.code === 0 && /echo: \[From peer .+\] short one/.test(shortCli.out), JSON.stringify(shortCli));

// ---- file types
check("the admin allows only text files", (await post(policyPath, { policy: { allowedMimeTypes: ["text/plain"] } })).status < 300);
const { writeFileSync: wf } = await import("node:fs");
wf("/tmp/pic.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
wf("/tmp/ok.txt", "plain text\n");
const png = cli(PEER_HOME, ["ask", m2.peerId, "look at this", "--attach", "/tmp/pic.png", "--wait", "5"]);
check("an image is refused by the file-type rule", png.code === 1 && /policy for this link refused it: this link does not allow that file type/.test(png.err), JSON.stringify(png));
const txt = cli(PEER_HOME, ["ask", m2.peerId, "read this", "--attach", "/tmp/ok.txt", "--wait", "90"]);
check("a text file is allowed", txt.code === 0 && /echo: \[From peer .+\] read this/.test(txt.out), JSON.stringify(txt));

// ---- file size
check("the admin limits files to 1 KB", (await post(policyPath, { policy: { maxAttachmentBytes: 1024 } })).status < 300);
wf("/tmp/two-kb.txt", "z".repeat(2048));
const big = cli(PEER_HOME, ["ask", m2.peerId, "a big one", "--attach", "/tmp/two-kb.txt", "--wait", "5"]);
check("a file over the size limit is refused", big.code === 1 && /larger than this link allows/.test(big.err), JSON.stringify(big));

// ---- opening hours
const hh = (d) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
const now = Date.now();
check("the admin closes the link for two hours that start in one hour", (await post(policyPath, { policy: { activeHours: { start: hh(new Date(now + 3600e3)), end: hh(new Date(now + 3 * 3600e3)), timezone: "UTC" } } })).status < 300);
const closed = await failure(hub.peerLinkAsk({ ...as1, toPeerId: m2.peerId, question: "are you open?" }));
check("outside the hours the question is refused", closed?.status === 403 && /outside the hours/.test(closed.detail ?? ""), JSON.stringify(closed && { s: closed.status, d: closed.detail }));
check("the admin opens the link for a window around now", (await post(policyPath, { policy: { activeHours: { start: hh(new Date(now - 3600e3)), end: hh(new Date(now + 3600e3)), timezone: "UTC" } } })).status < 300);
const open = await hub.peerLinkAsk({ ...as1, toPeerId: m2.peerId, question: "now open" }).then(() => true, () => false);
check("inside the hours the question goes through", open);

// ---- hourly cap
check("the admin caps the link at 2 messages an hour", (await post(policyPath, { policy: { maxMessagesPerHour: 2 } })).status < 300);
const sent = [];
for (let i = 0; i < 3; i++) { sent.push(await status(hub.peerLinkAsk({ ...as1, toPeerId: m2.peerId, question: `cap ${i}` }))); await sleep(1100); }
check("the third message in the hour is refused with 429", sent.filter((s) => s === 200 || s === 201).length <= 2 && sent[2] === 429, JSON.stringify(sent));
check("clearing the policy removes every limit", (await post(policyPath, { policy: {} })).status < 300);
check("after clearing, messages go through again", (await status(hub.peerLinkAsk({ ...as1, toPeerId: m2.peerId, question: "free again" }))) < 300);

// ---- audit search
const deny = await get("/api/hub/audit-events?decision=deny&action=link.ask&limit=100");
const denyRows = deny.body.events ?? [];
check("audit search by decision returns only denials", deny.status === 200 && denyRows.length >= 4 && denyRows.every((e) => e.decision === "deny" && e.action === "link.ask"), JSON.stringify(deny.body).slice(0, 300));
check("a denial records why", denyRows.some((e) => /longer than this link allows/.test(JSON.stringify(e.metadata))));
const byTarget = await get(`/api/hub/audit-events?target=${encodeURIComponent(link.id)}&limit=100`);
check("audit search by target finds the policy changes", (byTarget.body.events ?? []).some((e) => e.action === "link.policy"), JSON.stringify(byTarget.body).slice(0, 300));
check("an unknown query key is refused", (await get("/api/hub/audit-events?bogus=1")).status === 400);

// ---- approved skills and models, drift
check("governance needs a dashboard session", (await post("/api/hub/governance", { approvedSkills: [], approvedModels: [], auditRetentionDays: 0, messageRetentionDays: 0, maskExports: false }, false)).status === 401);
check("a retention of 3 days is refused", (await post("/api/hub/governance", { approvedSkills: [], approvedModels: [], auditRetentionDays: 3, messageRetentionDays: 0, maskExports: false })).status === 400);
check("a skill name with a control character is refused", (await post("/api/hub/governance", { approvedSkills: ["bad\nname"], approvedModels: [], auditRetentionDays: 0, messageRetentionDays: 0, maskExports: false })).status === 400);
const g0 = await get("/api/hub/drift");
check("with no approved list nothing is enforced", g0.status === 200 && g0.body.enforced === false && (g0.body.drift ?? []).length === 0, JSON.stringify(g0.body));
const rep = await hub.reportPeerAgents({ ...as1, runtime: "hermes", agents: [{ id: "gov-agent", name: "Governed", model: "model-bad", skills: [{ name: "shell" }, { name: "weather" }] }] }).then(() => true, (e) => String(e.message));
check("a peer reports an agent with its model and skills", rep === true, String(rep));
const saved = await post("/api/hub/governance", { approvedSkills: ["weather"], approvedModels: ["model-ok"], auditRetentionDays: 0, messageRetentionDays: 0, maskExports: false });
check("the admin approves one skill and one model", saved.status < 300, JSON.stringify(saved.body));
const d1 = await get("/api/hub/drift");
const mine = (d1.body.drift ?? []).filter((d) => d.agentId === "gov-agent");
check("drift is enforced and flags the model and the skill that are not approved", d1.body.enforced === true && mine.some((d) => d.kind === "model" && d.name === "model-bad") && mine.some((d) => d.kind === "skill" && d.name === "shell"), JSON.stringify(mine));
check("an approved skill is not flagged", !mine.some((d) => d.name === "weather"));
await sleep(1100);
await hub.reportPeerAgents({ ...as1, runtime: "hermes", agents: [{ id: "gov-agent", name: "Governed", model: "model-ok", skills: [{ name: "weather" }] }] });
const d2 = await get("/api/hub/drift");
check("once the agent is inside the lists the drift is gone", !(d2.body.drift ?? []).some((d) => d.agentId === "gov-agent"), JSON.stringify(d2.body.drift));
const gGet = await get("/api/hub/governance");
check("the dashboard reads the saved lists", gGet.status === 200 && gGet.body.approvedSkills?.[0] === "weather" && gGet.body.approvedModels?.[0] === "model-ok", JSON.stringify(gGet.body));

// ---- masking
sql(`INSERT INTO audit_events(id, actor_id, action, target_id, decision, metadata_json, happened_at)
     VALUES ('e2e_mask_1','own_e2e','e2e.mask','t','allow','{"contact":"jane.doe@example.com","phone":"+6281234567890","token":"abcdefghijklmnopqrstuvwxyz0123456789ABCD"}', now())`);
const raw = JSON.stringify((await get("/api/hub/audit-events?action=e2e.mask")).body);
check("with masking off the audit log shows the data as recorded", raw.includes("jane.doe@example.com") && raw.includes("6281234567890"), raw.slice(0, 200));
check("the admin turns masking on", (await post("/api/hub/governance", { approvedSkills: ["weather"], approvedModels: ["model-ok"], auditRetentionDays: 0, messageRetentionDays: 0, maskExports: true })).status < 300);
const masked = JSON.stringify((await get("/api/hub/audit-events?action=e2e.mask")).body);
check("with masking on the email, phone and token are hidden", !masked.includes("jane.doe") && !masked.includes("6281234567890") && !masked.includes("abcdefghijklmnopqrstuvwxyz0123456789ABCD") && masked.includes("example.com"), masked.slice(0, 300));
check("masking changed what is shown, not what is stored", sql(`SELECT metadata_json->>'contact' FROM audit_events WHERE id='e2e_mask_1'`) === "jane.doe@example.com");

// ---- retention: age some rows, save the policy, and let the shell restart the Hub
const closedConv = sql(`SELECT conversation_id FROM link_conversations ORDER BY created_at LIMIT 1`);
const openConv = sql(`SELECT conversation_id FROM link_conversations ORDER BY created_at DESC LIMIT 1`);
check("there are two link conversations to work with", !!closedConv && !!openConv && closedConv !== openConv, `${closedConv} ${openConv}`);
sql(`UPDATE conversations SET status='closed' WHERE id='${closedConv}'`);
sql(`UPDATE messages SET created_at = now() - interval '400 days' WHERE conversation_id='${closedConv}'`);
sql(`INSERT INTO audit_events(id, actor_id, action, target_id, decision, metadata_json, happened_at) VALUES ('e2e_old_audit','own_e2e','e2e.old','t','allow','{}', now() - interval '400 days')`);
sql(`INSERT INTO audit_events(id, actor_id, action, target_id, decision, metadata_json, happened_at) VALUES ('e2e_new_audit','own_e2e','e2e.new','t','allow','{}', now())`);
check("the admin keeps audit 90 days and message text 30 days", (await post("/api/hub/governance", { approvedSkills: ["weather"], approvedModels: ["model-ok"], auditRetentionDays: 90, messageRetentionDays: 30, maskExports: true })).status < 300);
writeFileSync(STATE, JSON.stringify({ closed: closedConv, open: openConv }));
process.exit(failed);
