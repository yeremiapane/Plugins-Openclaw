// Stage 9 of the install E2E: admin-controlled links between two real peers, no mocks.
//   dashboard BFF (signed writes) -> Hub (real PostgreSQL, migration 0028) -> peer plugin CLI (`superlink links|ask`)
// Both peers run the real `run` loop against the fake local agent, which echoes what it is asked.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { ADMIN_DIR, PEER_DIR, PEER2_DIR, PEER_HOME, PEER2_HOME, PLUGIN_DIST, HUB = "http://127.0.0.1:8080", DASH = "http://127.0.0.1:8088" } = process.env;
const imp = (p) => import(pathToFileURL(join(PLUGIN_DIST, p)).href);
const { HubClient, HubError } = await imp("hub-client/client.js");
const { PeerIdentityStore } = await imp("peer/identity.js");

let failed = 0;
const ok = (d) => console.log(`PASS  ${d}`);
const bad = (d, why) => { failed = 1; console.log(`FAIL  ${d}${why ? " :: " + why : ""}`); };
const check = (d, cond, why) => (cond ? ok(d) : bad(d, why));
const status = (p) => p.then(() => 200, (e) => (e instanceof HubError ? e.status : -1));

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

const s1 = new PeerIdentityStore(PEER_DIR);
const s2 = new PeerIdentityStore(PEER2_DIR);
const m1 = s1.loadMetadata(), k1 = s1.loadKeyPair(), m2 = s2.loadMetadata(), k2 = s2.loadKeyPair();
check("both peers have a pairing identity", !!m1 && !!k1 && !!m2 && !!k2);
if (!m1 || !k1 || !m2 || !k2) process.exit(1);
const hub = new HubClient({ baseUrl: HUB });
const as1 = { peerId: m1.peerId, privateKey: k1.privateKey };
const as2 = { peerId: m2.peerId, privateKey: k2.privateKey };

// The Hub accepts each signed request once per second; an identical read in the same second is treated as a replay.
const links = async (who) => {
  try { return await hub.listPeerLinks(who); } catch (e) {
    if (!(e instanceof HubError) || e.status !== 401) throw e;
    await new Promise((r) => setTimeout(r, 1100));
    return hub.listPeerLinks(who);
  }
};

// The real CLI, exactly as a Hermes or OpenClaw agent would run it.
const cli = (home, args) => {
  const r = spawnSync("superlink", args, { env: { ...process.env, HOME: home, SUPERLINK_ALLOW_INSECURE_HUB: "1" }, encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
};

// ---- no link yet: nothing is allowed
check("with no link a peer sees no one to talk to", (await links(as1)).length === 0);
check("with no link, asking another peer is refused with 403", (await status(hub.peerLinkAsk({ ...as1, toPeerId: m2.peerId, question: "hi" }))) === 403);
const none = cli(PEER_HOME, ["links"]);
check("`superlink links` says there are none", none.code === 0 && /no links/.test(none.out), JSON.stringify(none));

// ---- the admin allows peer 1 to start, through the dashboard (signed write)
check("a link needs a dashboard session", (await post("/api/hub/links", { peerA: m1.peerId, peerB: m2.peerId, direction: "a_to_b" }, false)).status === 401);
check("a self link is refused", (await post("/api/hub/links", { peerA: m1.peerId, peerB: m1.peerId, direction: "both" })).status === 400);
check("a bad direction is refused", (await post("/api/hub/links", { peerA: m1.peerId, peerB: m2.peerId, direction: "sideways" })).status === 400);
check("an unknown peer is refused", (await post("/api/hub/links", { peerA: m1.peerId, peerB: "peer_does_not_exist", direction: "both" })).status >= 400);
const set = await post("/api/hub/links", { peerA: m1.peerId, peerB: m2.peerId, direction: "a_to_b" });
check("the admin links the two peers (peer 1 may start)", set.status >= 200 && set.status < 300, `${set.status} ${JSON.stringify(set.body)}`);
const list = await get("/api/hub/links");
const link = (list.body.links ?? [])[0];
check("the dashboard lists exactly that link", list.status === 200 && (list.body.links ?? []).length === 1 && !!link?.id, JSON.stringify(list.body));
const again = await post("/api/hub/links", { peerA: m2.peerId, peerB: m1.peerId, direction: "b_to_a" });
check("setting the same pair again (other order) updates it, not duplicates", again.status < 300 && ((await get("/api/hub/links")).body.links ?? []).length === 1, JSON.stringify(again.body));

// ---- each side sees only its own side of the link
const v1 = await links(as1);
const v2 = await links(as2);
check("peer 1 sees peer 2 and may start", v1.length === 1 && v1[0].peerId === m2.peerId && v1[0].canStart && !v1[0].canReceive, JSON.stringify(v1));
check("peer 2 sees peer 1 and may only receive", v2.length === 1 && v2[0].peerId === m1.peerId && !v2[0].canStart && v2[0].canReceive, JSON.stringify(v2));

// ---- allowed direction works end to end: peer 1 -> Hub -> peer 2's agent -> answer back
const q = cli(PEER_HOME, ["ask", m2.peerId, "what", "is", "the", "plan?", "--wait", "90"]);
check("peer 1 asks peer 2 with the CLI and gets the answer", q.code === 0 && /echo: \[From peer .+\] what is the plan\?/.test(q.out), JSON.stringify(q));
const asked = readFileSync(join(process.env.FAKE_OPENCLAW_DIR || "/tmp/fake-openclaw", "asked.log"), "utf8");
check("peer 2's agent saw the question labelled as coming from a peer", /\[From peer [^\]]+\] what is the plan\?/.test(asked), asked);
check("the CLI printed no key or token", !/PRIVATE|bearer/i.test(q.out + q.err));
const mine = await links(as1);
check("`links` lists the other peer by its name", cli(PEER_HOME, ["links"]).out.includes(m2.peerId) && mine.length === 1);

// ---- the reverse direction is not allowed, and a peer cannot read another peer's conversation
const ask = await hub.peerLinkAsk({ ...as1, toPeerId: m2.peerId, question: "second question" });
check("asking returns a conversation id", typeof ask.conversationId === "string" && ask.conversationId !== "");
check("peer 2 may not start toward peer 1 (403)", (await status(hub.peerLinkAsk({ ...as2, toPeerId: m1.peerId, question: "hi" }))) === 403);
check("peer 2 cannot read the conversation peer 1 started (404)", (await status(hub.peerLinkMessages({ ...as2, conversationId: ask.conversationId }))) === 404);
check("peer 2 cannot follow up on it either (404)", (await status(hub.peerLinkFollowUp({ ...as2, conversationId: ask.conversationId, question: "x" }))) === 404);
const answered = async () => { for (let i = 0; i < 60; i++) { const r = await hub.peerLinkMessages({ ...as1, conversationId: ask.conversationId }); if (r.messages.some((m) => m.kind === "ANSWER")) return true; await new Promise((x) => setTimeout(x, 1500)); } return false; };
check("the answer to the second question arrives", await answered());
const fu = await status(hub.peerLinkFollowUp({ ...as1, conversationId: ask.conversationId, question: "and one more thing" }));
check("peer 1 can follow up on its own conversation", fu === 200 || fu === 201, String(fu));

// ---- files over a link: a small one rides inside the question, a large one goes up to the conversation
const noteBody = "quarterly numbers: 1,2,3\n";
writeFileSync("/tmp/note.txt", noteBody);
const withFile = cli(PEER_HOME, ["ask", m2.peerId, "please", "read", "the", "file", "--attach", "/tmp/note.txt", "--wait", "90"]);
check("peer 1 asks with a small file attached and gets the answer", withFile.code === 0 && /echo: \[From peer .+\] please read the file/.test(withFile.out), JSON.stringify(withFile));
const askedAfter = readFileSync(join(process.env.FAKE_OPENCLAW_DIR || "/tmp/fake-openclaw", "asked.log"), "utf8");
check("peer 2's agent was handed the file (name and type)", /name=[^ ]*note\.txt mime=text\/plain/.test(askedAfter), askedAfter.slice(-400));
writeFileSync("/tmp/big.bin", Buffer.alloc(100_000, 7));
const bigFirst = cli(PEER_HOME, ["ask", m2.peerId, "big", "one", "--attach", "/tmp/big.bin", "--wait", "5"]);
check("a large file on a first question is refused with an explanation, nothing sent", bigFirst.code === 2 && /Start the conversation with a text question first/.test(bigFirst.err), JSON.stringify(bigFirst));
const fc = await hub.peerLinkAsk({ ...as1, toPeerId: m2.peerId, question: "a fresh conversation for files" });
const fcAnswered = async () => { for (let i = 0; i < 60; i++) { const r = await hub.peerLinkMessages({ ...as1, conversationId: fc.conversationId }); if (r.messages.some((m) => m.kind === "ANSWER")) return true; await new Promise((x) => setTimeout(x, 1500)); } return false; };
check("a fresh conversation gets its first answer", await fcAnswered());
const bigBytes = Buffer.alloc(100_000, 7);
const bigSha = createHash("sha256").update(bigBytes).digest("hex");
const up = await hub.uploadLinkAttachment({ ...as1, conversationId: fc.conversationId, mimeType: "application/octet-stream", name: "big.bin", bytes: bigBytes, sha256: bigSha });
check("a large file is stored on the conversation", typeof up.id === "string" && up.id !== "", JSON.stringify(up));
const upBad = await status(hub.uploadLinkAttachment({ ...as1, conversationId: fc.conversationId, mimeType: "application/octet-stream", name: "big.bin", bytes: bigBytes, sha256: "0".repeat(64) }));
check("a file whose digest does not match is refused", upBad >= 400 && upBad < 500, String(upBad));
check("the other peer cannot upload into that conversation (404)", (await status(hub.uploadLinkAttachment({ ...as2, conversationId: fc.conversationId, mimeType: "text/plain", name: "x.txt", bytes: Buffer.from("x"), sha256: createHash("sha256").update("x").digest("hex") }))) === 404);
const refd = await status(hub.peerLinkFollowUp({ ...as1, conversationId: fc.conversationId, question: "see the big file", attachments: [{ id: up.id, mimeType: "application/octet-stream", name: "big.bin", sizeBytes: bigBytes.length, sha256: bigSha }] }));
check("a follow-up can reference the stored file", refd === 200 || refd === 201, String(refd));
check("a file sent by the asker is not downloadable as an answer file (404)", (await status(hub.downloadLinkAttachment({ ...as1, conversationId: fc.conversationId, attachmentId: up.id }))) === 404);
check("the other peer cannot download through this conversation (404)", (await status(hub.downloadLinkAttachment({ ...as2, conversationId: fc.conversationId, attachmentId: up.id }))) === 404);
check("a follow-up pointing at someone else's file id is refused", (await status(hub.peerLinkFollowUp({ ...as1, conversationId: fc.conversationId, question: "x", attachments: [{ id: "att_not_mine", mimeType: "text/plain", name: "x", sizeBytes: 1, sha256: "0".repeat(64) }] }))) >= 400);

// ---- clarification replies: only the asker, only when something is waiting
check("answering a clarification when none is waiting is refused", (await status(hub.peerLinkClarify({ ...as1, conversationId: fc.conversationId, clarificationId: "msg_none", answer: "yes" }))) >= 400);
check("the other peer cannot answer a clarification in that conversation (404)", (await status(hub.peerLinkClarify({ ...as2, conversationId: fc.conversationId, clarificationId: "msg_none", answer: "yes" }))) === 404);
const noClar = cli(PEER_HOME, ["clarify", fc.conversationId, "yes"]);
check("`superlink clarify` says nothing is waiting", noClar.code === 1 && /nothing is waiting/.test(noClar.err), JSON.stringify(noClar));
const anonClar = await fetch(`${HUB}/v1/peer/links/conversations/${fc.conversationId}/clarify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clarificationId: "x", answer: "y" }) });
check("an unsigned clarification reply is refused", anonClar.status === 401, String(anonClar.status));

// ---- unsigned and forged requests
const anon = await fetch(`${HUB}/v1/peer/links`);
check("an unsigned peer request is refused", anon.status === 401, String(anon.status));
const anonAsk = await fetch(`${HUB}/v1/peer/links/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ toPeerId: m2.peerId, question: "x" }) });
check("an unsigned ask is refused", anonAsk.status === 401, String(anonAsk.status));
const forged = await status(hub.listPeerLinks({ peerId: m1.peerId, privateKey: k2.privateKey }));
check("a request signed with another peer's key is refused", forged === 401, String(forged));

// ---- both directions
check("the admin lets both start", (await post("/api/hub/links", { peerA: m1.peerId, peerB: m2.peerId, direction: "both" })).status < 300);
const back = cli(PEER2_HOME, ["ask", m1.peerId, "ping", "--wait", "90"]);
check("now peer 2 can ask peer 1 and gets the answer", back.code === 0 && /echo: \[From peer .+\] ping/.test(back.out), JSON.stringify(back));

// ---- removing the link cuts everything off
const rm = await post(`/api/hub/links/${link.id}/remove`, { reason: "e2e" });
check("the admin removes the link", rm.status >= 200 && rm.status < 300, `${rm.status} ${JSON.stringify(rm.body)}`);
check("removing an absent link is a 404", (await post(`/api/hub/links/${link.id}/remove`, { reason: "e2e" })).status === 404);
check("the dashboard list is empty again", ((await get("/api/hub/links")).body.links ?? []).length === 0);
check("peer 1 can no longer start (403)", (await status(hub.peerLinkAsk({ ...as1, toPeerId: m2.peerId, question: "hi" }))) === 403);
check("peer 2 can no longer start (403)", (await status(hub.peerLinkAsk({ ...as2, toPeerId: m1.peerId, question: "hi" }))) === 403);
check("an old link conversation can no longer be read (403)", (await status(hub.peerLinkMessages({ ...as1, conversationId: ask.conversationId }))) === 403);
const gone = cli(PEER_HOME, ["ask", m2.peerId, "hello", "--wait", "5"]);
check("the CLI reports that the admin has not allowed it", gone.code === 1 && /admin has not allowed/.test(gone.err), JSON.stringify(gone));
check("removal without a session is refused", (await post(`/api/hub/links/${link.id}/remove`, { reason: "e2e" }, false)).status === 401);

// ---- everything above left a trail
const audit = JSON.stringify((await get("/api/hub/audit-events")).body);
check("the audit trail has link.set, link.remove, an allowed ask and a denied ask", ["link.set", "link.remove", "link.ask"].every((a) => audit.includes(a)) && audit.includes("deny"), audit.slice(0, 300));

process.exit(failed);
