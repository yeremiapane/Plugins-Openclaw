// Peer-to-peer links as the CLI sees them: list who this machine may talk to, ask them, read the answer.
// The admin decides who may talk to whom; the Hub enforces it. Nothing here can widen that.
import { createHash, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import type { HubClient } from "../hub-client/client.js";
import { HubError } from "../hub-client/client.js";
import type { MessageView } from "../hub-client/types.js";
import type { AttachmentRef } from "../protocol/attachment.js";
import type { AttachmentSink } from "./attachment-sink.js";

export interface LinkCliDeps {
  hub: HubClient;
  peerId: string;
  privateKey: KeyObject;
  out: (line: string) => void;
  err: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Where files an answer carries are saved. Without it, they are listed but not stored. */
  sink?: AttachmentSink;
  /** Test seam: reads a local file to send. */
  readFile?: (path: string) => { bytes: Uint8Array; size: number };
}

/** Same ceiling as the protocol's inline attachment, and the Hub's limit on stored files is separate. */
const MAX_INLINE_BYTES = 65536;
const MAX_ATTACH_FILES = 5;
const MAX_ATTACH_BYTES = 25 * 1024 * 1024;
const NEEDS_INPUT_EXIT = 4;

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".html": "text/html",
  ".pdf": "application/pdf", ".zip": "application/zip", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp",
};

/** Same shape the Hub accepts for an agent id; checked here so a typo is reported before any request. */
const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

const DEFAULT_WAIT_S = 120;
const MAX_WAIT_S = 600;
const POLL_MS = 2000;

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function describe(e: unknown): string {
  if (e instanceof HubError) {
    if ((e.status === 403 || e.status === 429) && e.detail !== undefined) return `the admin's policy for this link refused it: ${e.detail}`;
    if (e.status === 403) return "the admin has not allowed that conversation (check `superlink links`)";
    if (e.status === 404) return "no such peer or conversation";
    if (e.status === 409) return "the previous question in this conversation has not been answered yet";
    return `Hub refused (${e.status}): ${e.message}`;
  }
  return e instanceof Error ? e.message : "unknown error";
}

export interface LinkAnswer {
  text?: string;
  attachments?: readonly AttachmentRef[];
  /** The other agent asked something and is waiting for the reply. */
  clarification?: { id: string; text: string };
}

/** The newest answer, and what the other side is still waiting on. */
export function latestAnswer(messages: readonly MessageView[]): LinkAnswer {
  let text: string | undefined;
  let attachments: readonly AttachmentRef[] | undefined;
  let clarification: { id: string; text: string } | undefined;
  for (const m of messages) {
    if (m.kind === "ANSWER") {
      text = m.text ?? "";
      attachments = m.attachments;
      clarification = undefined;
    } else if (m.kind === "CLARIFICATION_REQUEST") {
      clarification = { id: m.id, text: m.text ?? "" };
    } else if (m.kind === "QUESTION" || m.kind === "CLARIFICATION_RESPONSE") {
      // A newer question means the earlier answer no longer settles it.
      if (m.kind === "QUESTION") {
        text = undefined;
        attachments = undefined;
      }
      clarification = undefined;
    }
  }
  return {
    ...(text !== undefined ? { text } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(clarification !== undefined ? { clarification } : {}),
  };
}

/**
 * The Hub accepts each signed request once, and signatures are per second. Two identical reads in the same
 * second (a script calling `links` twice) look like a replay and get a 401, so wait a second and sign again.
 */
async function readWithRetry<T>(d: LinkCliDeps, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (!(e instanceof HubError) || e.status !== 401) throw e;
    await (d.sleep ?? realSleep)(1100);
    return call();
  }
}

export async function cmdLinks(d: LinkCliDeps): Promise<number> {
  try {
    const peers = await readWithRetry(d, () => d.hub.listPeerLinks({ peerId: d.peerId, privateKey: d.privateKey }));
    if (peers.length === 0) {
      d.out("no links: the admin has not connected this peer to any other peer");
      return 0;
    }
    for (const p of peers) {
      const dir = p.canStart && p.canReceive ? "both ways" : p.canStart ? "you may start" : "they may start";
      d.out(`${p.peerId}  ${p.name}  [${dir}]${p.description ? `  ${p.description}` : ""}`);
      const pairs = (list: readonly { from: string; to: string }[]): string => list.map((x) => `${x.from === "*" ? "any" : x.from} -> ${x.to === "*" ? "any" : x.to}`).join(", ");
      if (p.mayAsk?.length) d.out(`    your agents may ask (--as -> --agent): ${pairs(p.mayAsk)}`);
      if (p.mayReceive?.length) d.out(`    they may ask your agents: ${pairs(p.mayReceive)}`);
    }
    return 0;
  } catch (e) {
    d.err(`links failed: ${describe(e)}`);
    return 1;
  }
}

/** Print the files an answer carried: inline ones are decoded, stored ones are fetched and checked against their digest. */
async function receiveFiles(conversationId: string, refs: readonly AttachmentRef[], d: LinkCliDeps): Promise<boolean> {
  let ok = true;
  for (const ref of refs) {
    const label = ref.name ?? ref.id ?? "attachment";
    try {
      let bytes: Uint8Array;
      if (ref.data !== undefined) {
        bytes = Buffer.from(ref.data, "base64");
      } else if (ref.id !== undefined) {
        const id = ref.id;
        bytes = (await readWithRetry(d, () => d.hub.downloadLinkAttachment({ peerId: d.peerId, privateKey: d.privateKey, conversationId, attachmentId: id }))).bytes;
      } else {
        continue;
      }
      if (createHash("sha256").update(bytes).digest("hex") !== ref.sha256.toLowerCase()) {
        d.err(`attachment ${label} did not match its digest; not saved`);
        ok = false;
        continue;
      }
      if (!d.sink) {
        d.out(`attachment: ${label} (${bytes.length} bytes, not saved)`);
        continue;
      }
      const saved = await d.sink.write(conversationId, ref.name, ref.mimeType, bytes);
      d.out(`attachment saved: ${saved.path}`);
    } catch (e) {
      d.err(`attachment ${label} failed: ${describe(e)}`);
      ok = false;
    }
  }
  return ok;
}

async function waitForAnswer(conversationId: string, waitS: number, d: LinkCliDeps): Promise<number> {
  const sleep = d.sleep ?? realSleep;
  const now = d.now ?? Date.now;
  const deadline = now() + waitS * 1000;
  for (;;) {
    let r;
    try {
      r = await readWithRetry(d, () => d.hub.peerLinkMessages({ peerId: d.peerId, privateKey: d.privateKey, conversationId }));
    } catch (e) {
      d.err(`read failed: ${describe(e)}`);
      return 1;
    }
    const a = latestAnswer(r.messages);
    if (a.text !== undefined) {
      d.out(a.text);
      if (a.attachments && !(await receiveFiles(conversationId, a.attachments, d))) return 1;
      return 0;
    }
    if (a.clarification !== undefined) {
      d.out(`the other agent needs more information: ${a.clarification.text}`);
      d.err(`reply with: superlink clarify ${conversationId} "your answer"`);
      return NEEDS_INPUT_EXIT;
    }
    if (now() >= deadline) {
      d.err(`no answer yet; conversation ${conversationId}. Check later with: superlink answer ${conversationId}`);
      return 3;
    }
    await sleep(POLL_MS);
  }
}

function parseWait(flags: Record<string, string>, d: LinkCliDeps): number | undefined {
  if (flags["wait"] === undefined) return DEFAULT_WAIT_S;
  const n = Number(flags["wait"]);
  if (!Number.isFinite(n) || n < 0 || n > MAX_WAIT_S) {
    d.err(`--wait must be 0 to ${MAX_WAIT_S} seconds`);
    return undefined;
  }
  return n;
}

/**
 * Turn `--attach` paths into message references. Small files travel inside the message; larger ones are stored on
 * the conversation first, which needs a conversation to exist, so they go with a follow-up.
 */
async function buildAttachments(paths: readonly string[], conversation: string | undefined, d: LinkCliDeps): Promise<AttachmentRef[] | undefined> {
  if (paths.length > MAX_ATTACH_FILES) {
    d.err(`at most ${MAX_ATTACH_FILES} files per message`);
    return undefined;
  }
  const read = d.readFile ?? ((p: string) => ({ bytes: readFileSync(p), size: statSync(p).size }));
  const refs: AttachmentRef[] = [];
  for (const path of paths) {
    let file: { bytes: Uint8Array; size: number };
    try {
      if (!d.readFile && statSync(path).size > MAX_ATTACH_BYTES) throw new Error("larger than 25 MiB");
      file = read(path);
    } catch (e) {
      d.err(`cannot read ${path}: ${e instanceof Error ? e.message : "unknown error"}`);
      return undefined;
    }
    const name = basename(path);
    const mimeType = MIME_BY_EXT[extname(name).toLowerCase()] ?? "application/octet-stream";
    const sha256 = createHash("sha256").update(file.bytes).digest("hex");
    const base = { mimeType, name, sizeBytes: file.bytes.length, sha256 };
    if (file.bytes.length <= MAX_INLINE_BYTES) {
      refs.push({ ...base, data: Buffer.from(file.bytes).toString("base64") });
      continue;
    }
    if (conversation === undefined) {
      d.err(`${name} is larger than ${MAX_INLINE_BYTES / 1024} KiB. Start the conversation with a text question first, then send it: superlink ask --conversation <id> "..." --attach ${path}`);
      return undefined;
    }
    try {
      const up = await d.hub.uploadLinkAttachment({ peerId: d.peerId, privateKey: d.privateKey, conversationId: conversation, mimeType, name, bytes: file.bytes, sha256 });
      refs.push({ ...base, id: up.id });
    } catch (e) {
      d.err(`uploading ${name} failed: ${describe(e)}`);
      return undefined;
    }
  }
  return refs;
}

/**
 * `ask <peerId> <question…> [--agent TARGET] [--as MINE] [--attach FILE]… [--wait S]` starts a conversation
 * (--agent names the agent wanted on the other peer, --as the agent here that is asking);
 * `ask --conversation <id> <question…>` continues one, with the same agents it started with.
 */
export async function cmdAsk(flags: Record<string, string>, positional: readonly string[], d: LinkCliDeps): Promise<number> {
  const conversation = flags["conversation"];
  const parts = conversation ? positional : positional.slice(1);
  const toPeerId = conversation ? undefined : positional[0];
  const question = parts.join(" ").trim();
  if ((!conversation && !toPeerId) || question === "") {
    d.err('usage: superlink ask <peerId> "question" [--agent TARGET] [--as MINE] [--attach FILE]... [--wait SECONDS]   |   superlink ask --conversation <id> "question"');
    return 2;
  }
  const waitS = parseWait(flags, d);
  if (waitS === undefined) return 2;
  const toAgent = flags["agent"]?.trim() || undefined;
  const fromAgent = flags["as"]?.trim() || undefined;
  if ((toAgent !== undefined && !AGENT_ID_RE.test(toAgent)) || (fromAgent !== undefined && !AGENT_ID_RE.test(fromAgent))) {
    d.err("--agent and --as take an agent id: letters, digits and . _ : - only");
    return 2;
  }
  if (conversation && (toAgent !== undefined || fromAgent !== undefined)) {
    d.err("a conversation keeps the agents it started with; start a new one to use other agents");
    return 2;
  }
  const paths = (flags["attach"] ?? "").split("\n").filter((p) => p !== "");
  const attachments = paths.length > 0 ? await buildAttachments(paths, conversation, d) : [];
  if (attachments === undefined) return 2;
  let id: string;
  try {
    const caller = { peerId: d.peerId, privateKey: d.privateKey };
    id = conversation
      ? (await d.hub.peerLinkFollowUp({ ...caller, conversationId: conversation, question, attachments })).conversationId
      : (await d.hub.peerLinkAsk({ ...caller, toPeerId: toPeerId!, question, attachments, ...(fromAgent ? { fromAgent } : {}), ...(toAgent ? { toAgent } : {}) })).conversationId;
  } catch (e) {
    d.err(`ask failed: ${describe(e)}`);
    return 1;
  }
  if (waitS === 0) {
    d.out(`asked; conversation ${id}. Read the answer with: superlink answer ${id}`);
    return 0;
  }
  return waitForAnswer(id, waitS, d);
}

/** `clarify <conversationId> <answer…> [--wait S]`: reply to what the other agent asked, then wait for the answer. */
export async function cmdClarify(flags: Record<string, string>, positional: readonly string[], d: LinkCliDeps): Promise<number> {
  const conversationId = positional[0];
  const answer = positional.slice(1).join(" ").trim();
  if (!conversationId || answer === "") {
    d.err('usage: superlink clarify <conversationId> "your answer" [--wait SECONDS]');
    return 2;
  }
  const waitS = parseWait(flags, d);
  if (waitS === undefined) return 2;
  try {
    const r = await readWithRetry(d, () => d.hub.peerLinkMessages({ peerId: d.peerId, privateKey: d.privateKey, conversationId }));
    const pending = latestAnswer(r.messages).clarification;
    if (pending === undefined) {
      d.err("nothing is waiting for a reply in that conversation");
      return 1;
    }
    await d.hub.peerLinkClarify({ peerId: d.peerId, privateKey: d.privateKey, conversationId, clarificationId: pending.id, answer });
  } catch (e) {
    d.err(`clarify failed: ${describe(e)}`);
    return 1;
  }
  if (waitS === 0) {
    d.out(`replied; conversation ${conversationId}. Read the answer with: superlink answer ${conversationId}`);
    return 0;
  }
  return waitForAnswer(conversationId, waitS, d);
}

/** `answer <conversationId>`: print the answer if there is one. */
export async function cmdAnswer(positional: readonly string[], d: LinkCliDeps): Promise<number> {
  const id = positional[0];
  if (!id) {
    d.err("usage: superlink answer <conversationId>");
    return 2;
  }
  return waitForAnswer(id, 0, d);
}
