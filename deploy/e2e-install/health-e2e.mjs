// Stage 8 of the install E2E: failure notifications through the real services, no mocks.
//   peer / owner plugin client -> Hub (real PostgreSQL, migration 0027) -> dashboard BFF (what the bell reads).
// Prints PASS/FAIL lines.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { ADMIN_DIR, PEER_DIR, PLUGIN_DIST, HUB = "http://127.0.0.1:8080", DASH = "http://127.0.0.1:8088" } = process.env;
const imp = (p) => import(pathToFileURL(join(PLUGIN_DIST, p)).href);
const { HubClient, HubError } = await imp("hub-client/client.js");
const { PeerIdentityStore } = await imp("peer/identity.js");

let failed = 0;
const ok = (d) => console.log(`PASS  ${d}`);
const bad = (d, why) => { failed = 1; console.log(`FAIL  ${d}${why ? " :: " + why : ""}`); };
const check = (d, cond, why) => (cond ? ok(d) : bad(d, why));

const user = readFileSync(join(ADMIN_DIR, "dashboard.env"), "utf8").match(/^DASH_ADMIN_USER=(.*)$/m)?.[1]?.trim() || "admin";
const password = readFileSync(join(ADMIN_DIR, "dashboard-password.txt"), "utf8").trim();
const login = await fetch(`${DASH}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: DASH }, body: JSON.stringify({ username: user, password }) });
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const csrf = (await login.json().catch(() => ({}))).csrf || "";
check("admin signs in to the dashboard", login.ok && cookie !== "" && csrf !== "", `status ${login.status}`);
const read = async () => { const r = await fetch(`${DASH}/api/hub/health`, { headers: { Cookie: cookie } }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const ack = async (id) => { const r = await fetch(`${DASH}/api/hub/health/${id}/ack`, { method: "POST", headers: { "Content-Type": "application/json", Origin: DASH, Cookie: cookie, "X-CSRF-Token": csrf }, body: JSON.stringify({ reason: "seen" }) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };

const owner = new HubClient({ baseUrl: HUB, bearer: readFileSync(join(ADMIN_DIR, "owner-token"), "utf8").trim() });
const store = new PeerIdentityStore(PEER_DIR);
const meta = store.loadMetadata();
const kp = store.loadKeyPair();
check("the peer has its pairing identity from the installer", !!meta && !!kp);
if (!meta || !kp) process.exit(1);
const asPeer = (issues) => owner.reportPeerHealth({ peerId: meta.peerId, privateKey: kp.privateKey, issues });

const before = await read();
check("the dashboard reads the notification list (empty at first)", before.status === 200 && (before.body.issues ?? []).length === 0, `${before.status} ${JSON.stringify(before.body)}`);

// ---- the peer reports a dead channel and an expired model login; the owner reports its own
const wa = { key: "channel:whatsapp:default", kind: "channel", severity: "error", subject: "WhatsApp (default)", code: "down", message: "Not connected" };
const oa = { key: "auth:openai", kind: "auth", severity: "error", subject: "openai login", code: "expired", message: "Login expired. Sign in again." };
await asPeer([wa, oa]);
await owner.reportOwnerHealth([{ key: "auth:xai", kind: "auth", severity: "warn", subject: "xai login", code: "expiring", message: "Login expires in 40m." }]);
let now = await read();
const list = now.body.issues ?? [];
const mine = list.filter((i) => i.peerId === meta.peerId);
const own = list.filter((i) => i.peerId === "");
check("the peer's two failures appear, tied to that peer", mine.length === 2 && mine.some((i) => i.key === wa.key) && mine.some((i) => i.key === oa.key), JSON.stringify(list));
check("the owner's own machine is reported with an empty peer id", own.length === 1 && own[0].key === "auth:xai");
check("three open, three not seen yet", now.body.open === 3 && now.body.unacked === 3, JSON.stringify({ open: now.body.open, unacked: now.body.unacked }));

// ---- a peer cannot report for another machine, and an unsigned report is refused
const anon = await fetch(`${HUB}/v1/peer/health`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ issues: [wa] }) });
check("an unsigned report is refused", anon.status === 401, String(anon.status));
const anonOwner = await fetch(`${HUB}/v1/health`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ issues: [wa] }) });
check("an owner report without the bearer is refused", anonOwner.status === 401, String(anonOwner.status));
const junk = await asPeer([{ ...wa, key: "bad key!" }]).then(() => 200, (e) => (e instanceof HubError ? e.status : -1));
check("a malformed issue is rejected with a 400", junk === 400, String(junk));
check("the rejected report changed nothing", ((await read()).body.open) === 3);

// ---- the admin marks one as seen through the dashboard (signed write)
const target = mine.find((i) => i.key === wa.key);
const a = await ack(target.id);
check("the dashboard acknowledges one issue", a.status >= 200 && a.status < 300, `${a.status} ${JSON.stringify(a.body)}`);
now = await read();
check("the count of unseen drops by one while it stays open", now.body.open === 3 && now.body.unacked === 2, JSON.stringify({ open: now.body.open, unacked: now.body.unacked }));
const noSession = await fetch(`${DASH}/api/hub/health/${target.id}/ack`, { method: "POST", headers: { "Content-Type": "application/json", Origin: DASH }, body: JSON.stringify({ reason: "seen" }) });
check("an acknowledge without a session is refused", noSession.status === 401, String(noSession.status));

// ---- a fixed problem leaves the next snapshot and shows as resolved; the other stays open
await asPeer([oa]);
now = await read();
const fixed = (now.body.issues ?? []).find((i) => i.key === wa.key);
check("the issue missing from the next snapshot is marked resolved", !!fixed?.resolvedAt, JSON.stringify(fixed));
check("only two stay open", now.body.open === 2, String(now.body.open));
await asPeer([]);
await owner.reportOwnerHealth([]);
now = await read();
check("empty snapshots resolve everything", now.body.open === 0 && now.body.unacked === 0, JSON.stringify({ open: now.body.open, unacked: now.body.unacked }));

process.exit(failed);
