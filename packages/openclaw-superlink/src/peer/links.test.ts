import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient, type FetchLike } from "../hub-client/client.js";
import { ed25519FromSeed } from "../crypto/keys.js";
import { PeerIdentityStore } from "./identity.js";
import { runCli, type CliDeps } from "./cli.js";
import { latestAnswer } from "./links.js";

interface Call {
  method: string;
  path: string;
  body: string;
  headers: Headers;
  bytes?: Uint8Array;
  signed: boolean;
}

function harness(handler: (c: Call) => { status: number; json?: unknown; raw?: Uint8Array }) {
  const dir = mkdtempSync(join(tmpdir(), "superlink-links-"));
  const store = new PeerIdentityStore(dir);
  store.saveKeyPair(ed25519FromSeed(new Uint8Array(32).fill(9)));
  store.saveMetadata({ hubBaseUrl: "https://hub.example", peerId: "peer-a", pairingId: "pair-1", ownerAFingerprint: "FP", state: "active" });
  store.saveHubPin("https://hub.example");
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetchFn: FetchLike = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    const c: Call = {
      method: init?.method ?? "GET",
      path: u.pathname,
      body: typeof init?.body === "string" ? init.body : "",
      headers,
      ...(init?.body instanceof Uint8Array ? { bytes: init.body } : {}),
      signed: headers.has("x-superlink-peer-signature") || [...headers.keys()].some((k) => k.includes("signature")),
    };
    calls.push(c);
    const r = handler(c);
    if (r.raw) return new Response(r.raw, { status: r.status, headers: { "content-type": "text/plain" } });
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
  }) as FetchLike;
  const d: CliDeps = {
    store,
    makeHub: (baseUrl) => new HubClient({ baseUrl, fetch: fetchFn }),
    confirm: () => false,
    display: () => {},
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: {},
  };
  return { d, dir, calls, out, err, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("links lists who this peer may talk to, with the direction in plain words", async () => {
  const h = harness(() => ({
    status: 200,
    json: { peers: [
      { peerId: "peer-b", name: "Hermes", canStart: true, canReceive: false },
      { peerId: "peer-c", name: "Mira", canStart: false, canReceive: true },
      { peerId: "peer-d", name: "Nadia", canStart: true, canReceive: true },
    ] },
  }));
  try {
    assert.equal(await runCli(["links"], h.d), 0);
    assert.match(h.out[0]!, /peer-b  Hermes  \[you may start\]/);
    assert.match(h.out[1]!, /\[they may start\]/);
    assert.match(h.out[2]!, /\[both ways\]/);
    assert.equal(h.calls[0]!.path, "/v1/peer/links");
    assert.ok(h.calls[0]!.signed, "the request is signed with the peer key");
  } finally {
    h.done();
  }
});

test("ask opens a link conversation and prints the answer", async () => {
  let reads = 0;
  const h = harness((c) => {
    if (c.method === "POST") return { status: 201, json: { conversationId: "conv-1", turnId: "t1" } };
    reads++;
    return { status: 200, json: { peerId: "peer-b", messages: reads < 2 ? [{ id: "m1", kind: "QUESTION", createdAt: "x", text: "hi" }] : [{ id: "m1", kind: "QUESTION", createdAt: "x", text: "hi" }, { id: "m2", kind: "ANSWER", createdAt: "x", text: "the answer" }] } };
  });
  try {
    const code = await runCli(["ask", "peer-b", "what", "is", "up", "--wait", "30"], { ...h.d, sleep: async () => {} });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(h.calls[0]!.body), { toPeerId: "peer-b", question: "what is up" });
    assert.equal(h.calls[0]!.path, "/v1/peer/links/ask");
    assert.equal(h.out.at(-1), "the answer");
  } finally {
    h.done();
  }
});

test("ask --wait 0 returns the conversation id without polling", async () => {
  const h = harness(() => ({ status: 201, json: { conversationId: "conv-9", turnId: "t" } }));
  try {
    assert.equal(await runCli(["ask", "peer-b", "hello", "--wait", "0"], h.d), 0);
    assert.equal(h.calls.length, 1);
    assert.match(h.out[0]!, /conv-9/);
  } finally {
    h.done();
  }
});

test("a policy refusal shows the admin's reason, cleaned of control characters", async () => {
  const h = harness(() => ({ status: 403, json: { title: "forbidden", reason: "this link is open 08:00-18:00 Asia/Jakarta\u0007" } }));
  try {
    assert.equal(await runCli(["ask", "peer-b", "hello"], h.d), 1);
    assert.match(h.err[0]!, /policy for this link refused it: this link is open 08:00-18:00 Asia\/Jakarta$/);
  } finally {
    h.done();
  }
});

test("a refused direction says the admin has not allowed it", async () => {
  const h = harness(() => ({ status: 403, json: { title: "forbidden" } }));
  try {
    assert.equal(await runCli(["ask", "peer-b", "hello"], h.d), 1);
    assert.match(h.err[0]!, /admin has not allowed/);
  } finally {
    h.done();
  }
});

test("ask without a question or peer is a usage error and sends nothing", async () => {
  const h = harness(() => ({ status: 500, json: {} }));
  try {
    assert.equal(await runCli(["ask", "peer-b"], h.d), 2);
    assert.equal(await runCli(["ask"], h.d), 2);
    assert.equal(await runCli(["ask", "peer-b", "q", "--wait", "9999"], h.d), 2);
    assert.equal(h.calls.length, 0);
  } finally {
    h.done();
  }
});

test("links refuses to sign for a Hub URL that is not pinned", async () => {
  const h = harness(() => ({ status: 200, json: { peers: [] } }));
  try {
    h.d.store.saveMetadata({ hubBaseUrl: "https://evil.example", peerId: "peer-a", pairingId: "p", ownerAFingerprint: "FP", state: "active" });
    assert.equal(await runCli(["links"], h.d), 1);
    assert.equal(h.calls.length, 0);
  } finally {
    h.done();
  }
});

test("links needs a paired peer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superlink-links-"));
  try {
    const errs: string[] = [];
    const code = await runCli(["links"], { store: new PeerIdentityStore(dir), makeHub: () => new HubClient({ baseUrl: "https://h" }), confirm: () => false, display: () => {}, out: () => {}, err: (l) => errs.push(l) });
    assert.equal(code, 1);
    assert.match(errs[0]!, /not paired/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("latestAnswer: a newer question hides the earlier answer, a clarification is surfaced", () => {
  assert.deepEqual(latestAnswer([{ id: "1", kind: "QUESTION", createdAt: "", text: "q" }, { id: "2", kind: "ANSWER", createdAt: "", text: "a" }]), { text: "a" });
  assert.deepEqual(latestAnswer([{ id: "1", kind: "ANSWER", createdAt: "", text: "a" }, { id: "2", kind: "QUESTION", createdAt: "", text: "q2" }]), {});
  assert.deepEqual(latestAnswer([{ id: "1", kind: "QUESTION", createdAt: "", text: "q" }, { id: "2", kind: "CLARIFICATION_REQUEST", createdAt: "", text: "which?" }]), { clarification: { id: "2", text: "which?" } });
  const withFile = latestAnswer([{ id: "1", kind: "ANSWER", createdAt: "", text: "a", attachments: [{ id: "att", mimeType: "text/plain", sizeBytes: 1, sha256: "00" }] }]);
  assert.equal(withFile.attachments?.length, 1);
  // A newer question drops the files of the earlier answer too.
  assert.deepEqual(latestAnswer([{ id: "1", kind: "ANSWER", createdAt: "", text: "a", attachments: [{ id: "att", mimeType: "text/plain", sizeBytes: 1, sha256: "00" }] }, { id: "2", kind: "QUESTION", createdAt: "", text: "q" }]), {});
});

test("a read that looks like a same-second replay (401) is retried once with a fresh signature", async () => {
  let n = 0;
  const h = harness(() => (++n === 1 ? { status: 401, json: { title: "unauthorized" } } : { status: 200, json: { peers: [] } }));
  try {
    assert.equal(await runCli(["links"], { ...h.d, sleep: async () => {} }), 0);
    assert.equal(h.calls.length, 2);
  } finally {
    h.done();
  }
});

test("a persistent 401 is reported, not retried forever", async () => {
  const h = harness(() => ({ status: 401, json: { title: "unauthorized" } }));
  try {
    assert.equal(await runCli(["links"], { ...h.d, sleep: async () => {} }), 1);
    assert.equal(h.calls.length, 2);
  } finally {
    h.done();
  }
});

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const msgs = (...m: Array<Record<string, unknown>>) => ({ status: 200, json: { peerId: "peer-b", messages: m.map((x, i) => ({ id: `m${i}`, createdAt: "x", ...x })) } });

test("a clarification request is shown, ends with its own exit code, and clarify answers it then waits for the answer", async () => {
  let phase = 0;
  const h = harness((c) => {
    if (c.method === "POST" && c.path.endsWith("/clarify")) { phase = 1; return { status: 200, json: { status: "answered" } }; }
    if (c.method === "POST") return { status: 201, json: { conversationId: "conv-1", turnId: "t" } };
    return phase === 0
      ? msgs({ kind: "QUESTION", text: "q" }, { id: "clar-7", kind: "CLARIFICATION_REQUEST", text: "which environment?" })
      : msgs({ kind: "QUESTION", text: "q" }, { id: "clar-7", kind: "CLARIFICATION_REQUEST", text: "which environment?" }, { kind: "CLARIFICATION_RESPONSE", text: "prod" }, { kind: "ANSWER", text: "done in prod" });
  });
  try {
    assert.equal(await runCli(["ask", "peer-b", "deploy", "--wait", "5"], { ...h.d, sleep: async () => {} }), 4);
    assert.ok(h.out.some((l) => l.includes("which environment?")));
    assert.ok(h.err.some((l) => l.includes('superlink clarify conv-1')));

    h.out.length = 0;
    assert.equal(await runCli(["clarify", "conv-1", "prod", "--wait", "5"], { ...h.d, sleep: async () => {} }), 0);
    const post = h.calls.find((c) => c.path === "/v1/peer/links/conversations/conv-1/clarify")!;
    assert.deepEqual(JSON.parse(post.body), { clarificationId: "clar-7", answer: "prod" });
    assert.equal(h.out.at(-1), "done in prod");
  } finally {
    h.done();
  }
});

test("clarify with nothing pending, or without an answer, sends nothing", async () => {
  const h = harness(() => msgs({ kind: "QUESTION", text: "q" }, { kind: "ANSWER", text: "a" }));
  try {
    assert.equal(await runCli(["clarify", "conv-1", "yes"], h.d), 1);
    assert.match(h.err[0]!, /nothing is waiting/);
    assert.equal(await runCli(["clarify", "conv-1"], h.d), 2);
    assert.equal(await runCli(["clarify"], h.d), 2);
    assert.ok(h.calls.every((c) => c.method === "GET"));
  } finally {
    h.done();
  }
});

test("--attach sends a small file inside the question, and refuses a large one before a conversation exists", async () => {
  const h = harness(() => ({ status: 201, json: { conversationId: "conv-1", turnId: "t" } }));
  try {
    const small = join(h.dir, "notes.txt");
    writeFileSync(small, "hello file");
    assert.equal(await runCli(["ask", "peer-b", "see", "this", "--attach", small, "--wait", "0"], h.d), 0);
    const body = JSON.parse(h.calls[0]!.body);
    assert.equal(body.attachments.length, 1);
    assert.equal(body.attachments[0].name, "notes.txt");
    assert.equal(body.attachments[0].mimeType, "text/plain");
    assert.equal(body.attachments[0].sha256, sha("hello file"));
    assert.equal(Buffer.from(body.attachments[0].data, "base64").toString(), "hello file");

    const big = join(h.dir, "big.bin");
    writeFileSync(big, Buffer.alloc(70_000, 1));
    assert.equal(await runCli(["ask", "peer-b", "see", "--attach", big, "--wait", "0"], h.d), 2);
    assert.match(h.err.at(-1)!, /Start the conversation with a text question first/);
    assert.equal(h.calls.length, 1, "nothing was sent for the refused file");

    assert.equal(await runCli(["ask", "peer-b", "x", "--attach", join(h.dir, "missing.txt"), "--wait", "0"], h.d), 2);
    assert.match(h.err.at(-1)!, /cannot read/);
  } finally {
    h.done();
  }
});

test("a large file goes up to the conversation and the follow-up references it by id; several --attach flags are all kept", async () => {
  const h = harness((c) => (c.path.endsWith("/attachments") ? { status: 201, json: { id: "att-9", mimeType: "application/octet-stream", name: "big.bin", sizeBytes: 70000, status: "stored" } } : { status: 200, json: { conversationId: "conv-1", turnId: "t" } }));
  try {
    const big = join(h.dir, "big.bin");
    writeFileSync(big, Buffer.alloc(70_000, 1));
    const small = join(h.dir, "a.csv");
    writeFileSync(small, "a,b");
    assert.equal(await runCli(["ask", "--conversation", "conv-1", "more", "--attach", big, "--attach", small, "--wait", "0"], h.d), 0);
    const up = h.calls.find((c) => c.path === "/v1/peer/links/conversations/conv-1/attachments")!;
    assert.equal(up.bytes?.length, 70_000);
    assert.equal(up.headers.get("x-superlink-attachment-sha256"), sha(Buffer.alloc(70_000, 1)));
    assert.ok(up.signed);
    const ask = JSON.parse(h.calls.find((c) => c.path.endsWith("/ask"))!.body);
    assert.deepEqual(ask.attachments.map((a: { id?: string; data?: string; name: string }) => [a.name, a.id ?? "inline"]), [["big.bin", "att-9"], ["a.csv", "inline"]]);
  } finally {
    h.done();
  }
});

test("files in an answer are saved and checked: inline and stored ones arrive, a tampered one is refused", async () => {
  const good = "answer file body";
  const h = harness((c) => {
    if (c.path.includes("/attachments/att-good")) return { status: 200, raw: new TextEncoder().encode(good) };
    if (c.path.includes("/attachments/att-bad")) return { status: 200, raw: new TextEncoder().encode("not what was promised") };
    return msgs({ kind: "QUESTION", text: "q" }, { kind: "ANSWER", text: "see files", attachments: [
      { id: "att-good", name: "report.txt", mimeType: "text/plain", sizeBytes: good.length, sha256: sha(good) },
      { data: Buffer.from("tiny").toString("base64"), name: "tiny.txt", mimeType: "text/plain", sizeBytes: 4, sha256: sha("tiny") },
      { id: "att-bad", name: "bad.txt", mimeType: "text/plain", sizeBytes: 3, sha256: sha("expected") },
    ] });
  });
  try {
    assert.equal(await runCli(["answer", "conv-1"], h.d), 1, "a file that fails its check makes the command fail");
    assert.equal(h.out[0], "see files");
    const saved = h.out.filter((l) => l.startsWith("attachment saved: ")).map((l) => l.slice("attachment saved: ".length));
    assert.equal(saved.length, 2);
    assert.equal(readFileSync(saved.find((p) => p.endsWith("report.txt"))!, "utf8"), good);
    assert.equal(readFileSync(saved.find((p) => p.endsWith("tiny.txt"))!, "utf8"), "tiny");
    assert.ok(saved.every((p) => p.startsWith(join(h.dir, "inbox"))), "files stay under the peer's own folder");
    assert.ok(h.err.some((l) => l.includes("bad.txt") && l.includes("digest")));
    assert.ok(!existsSync(join(h.dir, "inbox", "attachments", "conv-1", "bad.txt")));
  } finally {
    h.done();
  }
});

test("ask --agent and --as send the agent pair, and the Hub's refusal for a pair is shown", async () => {
  const h = harness(() => ({ status: 201, json: { conversationId: "conv-7", turnId: "t" } }));
  try {
    assert.equal(await runCli(["ask", "peer-b", "hello", "--agent", "reader", "--as", "main", "--wait", "0"], h.d), 0);
    assert.deepEqual(JSON.parse(h.calls[0]!.body), { toPeerId: "peer-b", question: "hello", fromAgent: "main", toAgent: "reader" });
  } finally {
    h.done();
  }
  const refused = harness(() => ({ status: 403, json: { title: "forbidden", reason: "this link does not allow that agent to talk to that agent" } }));
  try {
    assert.equal(await runCli(["ask", "peer-b", "hello", "--agent", "writer"], refused.d), 1);
    assert.match(refused.err[0]!, /policy for this link refused it: this link does not allow that agent to talk to that agent$/);
  } finally {
    refused.done();
  }
});

test("a bad agent id, or agents on a follow-up, are refused before any request", async () => {
  const h = harness(() => ({ status: 500, json: {} }));
  try {
    assert.equal(await runCli(["ask", "peer-b", "hello", "--agent", "bad agent"], h.d), 2);
    assert.equal(await runCli(["ask", "peer-b", "hello", "--as", "x]y"], h.d), 2);
    assert.equal(await runCli(["ask", "--conversation", "conv-1", "more", "--agent", "reader"], h.d), 2);
    assert.equal(h.calls.length, 0);
  } finally {
    h.done();
  }
});

test("links shows the agent pairs the admin allows", async () => {
  const h = harness(() => ({
    status: 200,
    json: { peers: [{ peerId: "peer-b", name: "Hermes", canStart: true, canReceive: true, mayAsk: [{ from: "main", to: "reader" }, { from: "*", to: "ops" }], mayReceive: [{ from: "reader", to: "*" }] }] },
  }));
  try {
    assert.equal(await runCli(["links"], h.d), 0);
    assert.equal(h.out[1], "    your agents may ask (--as -> --agent): main -> reader, any -> ops");
    assert.equal(h.out[2], "    they may ask your agents: reader -> any");
  } finally {
    h.done();
  }
});
