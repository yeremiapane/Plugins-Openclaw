// Bridges validated SuperLink input to local A2A without exposing credentials.

import { randomUUID, createHash } from "node:crypto";
import { basename } from "node:path";
import type { Envelope } from "../protocol/envelope.js";
import type { NativeAdapter, NativeOutput } from "./native-adapter.js";
import type { A2aContextStore } from "./a2a-context-store.js";
import { parseAttachmentRefs, type AttachmentRef } from "../protocol/attachment.js";
import type { AttachmentSink } from "./attachment-sink.js";

export const ENV_A2A_BASE_URL = "SUPERLINK_A2A_URL";

export function resolveA2aBaseUrl(opts: {
  baseUrl?: string;
  env?: Record<string, string | undefined>;
} = {}): string | undefined {
  const env = opts.env ?? process.env;
  return opts.baseUrl ?? env[ENV_A2A_BASE_URL];
}

export interface A2aBearerSource {
  getBearer(): string | Promise<string>;
}

export function staticBearer(token: string): A2aBearerSource {
  return { getBearer: () => token };
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface AttachmentDownloader {
  downloadAttachment(id: string, bearer?: string): Promise<{ bytes: Uint8Array; mimeType: string; sizeBytes: number }>;
}

export interface A2aNativeAdapterConfig {
  baseUrl: string;
  bearer: A2aBearerSource;
  contextStore: A2aContextStore;
  attachmentSink?: AttachmentSink;
  attachmentDownloader?: AttachmentDownloader;
  fetch?: FetchLike;
  newId?: () => string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  /**
   * Finds the A2A origin of the agent a question names (peer links). Without it
   * only a question that names no agent can be answered.
   */
  routeAgent?: (agent: string) => Promise<string | null>;
}

/** Secret-free error for any A2A request/response failure. Never carries the bearer. */
export class A2aAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "A2aAdapterError";
  }
}

const DEFAULT_TIMEOUT_MS = 130_000;
const SUBMIT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
/**
 * Some A2A servers (e.g. Hermes) ignore returnImmediately and hold the
 * SendMessage connection open until the agent finishes. Bound the submit by
 * the remaining reply budget instead of a fixed 30s so those answers survive.
 */
const MIN_SUBMIT_TIMEOUT_MS = 1_000;
/** Hermes reports model/provider failures as a COMPLETED task with this text. */
const AGENT_ERROR_ANSWER_PATTERNS = [/Your request was not processed\./, /hermes doctor/];

function submitTimeout(deadline: number): number {
  return Math.max(MIN_SUBMIT_TIMEOUT_MS, Math.max(SUBMIT_TIMEOUT_MS, deadline - Date.now()));
}
const NON_TERMINAL_STATES = new Set(["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"]);

interface A2aTaskStatusMessage {
  parts?: Array<{ text?: unknown }>;
}
interface A2aTaskStatus {
  state: string;
  message?: A2aTaskStatusMessage;
}
interface A2aArtifact {
  parts?: Array<{ text?: unknown }>;
}
interface A2aTask {
  id?: string;
  contextId?: string;
  status: A2aTaskStatus;
  artifacts?: A2aArtifact[];
}

type SendResult =
  | { ok: true; task: A2aTask }
  | { ok: false; kind: "rpc_error"; code: number; message: string }
  | { ok: false; kind: "http_error"; status: number }
  | { ok: false; kind: "transport_error" }
  | { ok: false; kind: "malformed" };

function isSendError(r: SendResult): r is Extract<SendResult, { ok: false }> {
  return !r.ok;
}

function toAdapterError(r: Extract<SendResult, { ok: false }>): A2aAdapterError {
  switch (r.kind) {
    case "rpc_error":
      return new A2aAdapterError(`A2A request failed: ${r.code} ${r.message}`);
    case "http_error":
      return new A2aAdapterError(`A2A request failed: HTTP ${r.status}`);
    case "transport_error":
      return new A2aAdapterError("A2A request failed: transport error");
    case "malformed":
      return new A2aAdapterError("A2A gateway returned a malformed response");
  }
}

/** Reusable NativeAdapter backed by the local Gateway A2A endpoint. */
export class A2aNativeAdapter implements NativeAdapter {
  private readonly baseUrl: string;
  private readonly bearer: A2aBearerSource;
  private readonly contextStore: A2aContextStore;
  private readonly attachmentSink: AttachmentSink | undefined;
  private readonly attachmentDownloader: AttachmentDownloader | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly newId: () => string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly routeAgent: ((agent: string) => Promise<string | null>) | undefined;

  constructor(cfg: A2aNativeAdapterConfig) {
    if (!cfg.baseUrl) throw new Error("A2aNativeAdapter: baseUrl is required");
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    this.bearer = cfg.bearer;
    this.contextStore = cfg.contextStore;
    this.attachmentSink = cfg.attachmentSink;
    this.attachmentDownloader = cfg.attachmentDownloader;
    this.fetchImpl = cfg.fetch ?? ((input, init) => fetch(input, init));
    this.newId = cfg.newId ?? randomUUID;
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.pollIntervalMs = cfg.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.routeAgent = cfg.routeAgent;
  }

  /** The origin that answers this message: the default one, or the agent the Hub named. */
  private async originFor(inbound: Envelope): Promise<string> {
    const named = inbound.payload?.["toAgent"];
    if (named === undefined || named === "") return this.baseUrl;
    if (typeof named !== "string") throw new A2aAdapterError("A2A request refused: the agent name is not text");
    const origin = this.routeAgent === undefined ? null : await this.routeAgent(named);
    if (origin === null) {
      throw new A2aAdapterError(`this peer has no agent "${named.slice(0, 80)}" it can route to`);
    }
    return origin;
  }

  async handle(inbound: Envelope): Promise<NativeOutput> {
    const conversationId = inbound.conversationId;
    if (typeof conversationId !== "string" || conversationId.length === 0) {
      throw new Error("A2aNativeAdapter: inbound has no conversationId to answer on");
    }
    const origin = await this.originFor(inbound);
    const question = typeof inbound.payload?.["text"] === "string"
      ? (inbound.payload["text"] as string)
      : "";

    const attachmentRefs = parseAttachmentRefs(inbound.payload?.["attachments"]);
    const pointerLines: string[] = [];
    for (const ref of attachmentRefs) {
      const bytes = await this.resolveAttachmentBytes(ref);
      const actualSha256 = createHash("sha256").update(bytes).digest("hex");
      if (actualSha256 !== ref.sha256.toLowerCase()) {
        throw new A2aAdapterError(
          `A2A attachment rejected: sha256 mismatch for ${ref.name ?? ref.id ?? "attachment"}`,
        );
      }
      if (!this.attachmentSink) {
        throw new A2aAdapterError("A2A attachment rejected: no attachment sink is configured");
      }
      const { path } = await this.attachmentSink.write(conversationId, ref.name, ref.mimeType, bytes);
      pointerLines.push(`path=${path} name=${basename(path)} mime=${ref.mimeType} sha256=${ref.sha256}`);
    }
    // Bind generated media to the originating turn.
    const contextMarker = `[superlink-context conversationId=${conversationId}${
      inbound.turnId !== undefined ? ` turnId=${inbound.turnId}` : ""
    }]`;
    const bodyLines = pointerLines.length > 0 ? [question, "", ...pointerLines] : [question];
    const text = [...bodyLines, "", contextMarker].join("\n");

    const deadline = Date.now() + this.timeoutMs;
    const priorContextId = this.contextStore.get(conversationId);
    const attempt1 = await this.sendMessage(origin, text, priorContextId, deadline);

    let submitted: A2aTask;
    if (isSendError(attempt1)) {
      if (priorContextId === null) throw toAdapterError(attempt1);
      // Retry without context rather than merge an invalid session.
      const attempt2 = await this.sendMessage(origin, text, null, deadline);
      if (isSendError(attempt2)) throw toAdapterError(attempt2);
      submitted = attempt2.task;
    } else {
      submitted = attempt1.task;
    }

    const finalTask = await this.awaitCompletion(origin, submitted, deadline);
    return this.toOutput(inbound, finalTask, conversationId);
  }

  private async awaitCompletion(origin: string, task: A2aTask, deadline: number): Promise<A2aTask> {
    let current = task;
    while (NON_TERMINAL_STATES.has(current.status.state)) {
      if (Date.now() >= deadline) {
        throw new A2aAdapterError(
          `A2A task did not complete before the reply timeout (state: ${current.status.state})`,
        );
      }
      if (typeof current.id !== "string" || current.id.length === 0) {
        throw new A2aAdapterError("A2A gateway returned a task without an id to poll");
      }
      await sleep(this.pollIntervalMs);
      const polled = await this.getTask(origin, current.id, deadline);
      if (isSendError(polled)) throw toAdapterError(polled);
      current = polled.task;
    }
    return current;
  }

  private async resolveAttachmentBytes(ref: AttachmentRef): Promise<Uint8Array> {
    if (ref.data !== undefined) {
      return Buffer.from(ref.data, "base64");
    }
    if (!this.attachmentDownloader) {
      throw new A2aAdapterError("A2A attachment rejected: no attachment downloader is configured");
    }
    try {
      const downloaded = await this.attachmentDownloader.downloadAttachment(ref.id as string);
      return downloaded.bytes;
    } catch (err) {
      if (err instanceof A2aAdapterError) throw err;
      throw new A2aAdapterError(`A2A request failed: could not download attachment ${ref.id}`);
    }
  }

  private async sendMessage(origin: string, text: string, contextId: string | null, deadline: number): Promise<SendResult> {
    const message: Record<string, unknown> = {
      messageId: this.newId(),
      role: "ROLE_USER",
      parts: [{ text }],
    };
    if (contextId !== null) message["contextId"] = contextId;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: this.newId(),
      method: "SendMessage",
      params: { message, configuration: { returnImmediately: true } },
    });

    const bearer = await this.bearer.getBearer();
    let res: Response;
    try {
      res = await this.fetchImpl(`${origin}/a2a/v1`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body,
        signal: AbortSignal.timeout(submitTimeout(deadline)),
      });
    } catch {
      return { ok: false, kind: "transport_error" };
    }
    if (!res.ok) return { ok: false, kind: "http_error", status: res.status };

    let json: unknown;
    try {
      json = JSON.parse(await res.text());
    } catch {
      return { ok: false, kind: "malformed" };
    }
    const parsed = parseA2aRpcResponse(json);
    if (parsed === null) return { ok: false, kind: "malformed" };
    if (parsed.error) return { ok: false, kind: "rpc_error", code: parsed.error.code, message: parsed.error.message };
    if (!parsed.task) return { ok: false, kind: "malformed" };
    return { ok: true, task: parsed.task };
  }

  private async getTask(origin: string, taskId: string, deadline: number): Promise<SendResult> {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: this.newId(),
      method: "GetTask",
      params: { id: taskId },
    });

    const bearer = await this.bearer.getBearer();
    let res: Response;
    try {
      res = await this.fetchImpl(`${origin}/a2a/v1`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body,
        signal: AbortSignal.timeout(submitTimeout(deadline)),
      });
    } catch {
      return { ok: false, kind: "transport_error" };
    }
    if (!res.ok) return { ok: false, kind: "http_error", status: res.status };

    let json: unknown;
    try {
      json = JSON.parse(await res.text());
    } catch {
      return { ok: false, kind: "malformed" };
    }
    const parsed = parseA2aGetTaskResponse(json);
    if (parsed === null) return { ok: false, kind: "malformed" };
    if (parsed.error) return { ok: false, kind: "rpc_error", code: parsed.error.code, message: parsed.error.message };
    if (!parsed.task) return { ok: false, kind: "malformed" };
    return { ok: true, task: parsed.task };
  }

  private toOutput(
    inbound: Envelope,
    task: A2aTask,
    conversationId: string,
  ): NativeOutput {
    if (typeof task.contextId === "string" && task.contextId.length > 0) {
      this.contextStore.set(conversationId, task.contextId);
    }

    const state = task.status.state;
    if (state === "TASK_STATE_COMPLETED") {
      const answer =
        firstPartText(task.artifacts?.[0]?.parts) ?? firstPartText(task.status.message?.parts) ?? "";
      if (AGENT_ERROR_ANSWER_PATTERNS.some((re) => re.test(answer))) {
        // The agent could not run its model; do not relay this as a real answer.
        throw new A2aAdapterError("A2A task failed: the remote agent reported an internal error");
      }
      const payload: Record<string, unknown> = { text: answer };
      const out: NativeOutput = { kind: "answer", conversationId, payload };
      if (inbound.messageId) out.replyTo = inbound.messageId;
      if (inbound.turnId !== undefined) out.turnId = inbound.turnId;
      return out;
    }

    if (state === "TASK_STATE_FAILED" || state === "TASK_STATE_REJECTED") {
      const reason = firstPartText(task.status.message?.parts) ?? "no reason given";
      const verb = state === "TASK_STATE_FAILED" ? "failed" : "was rejected";
      throw new A2aAdapterError(`A2A task ${verb}: ${reason}`);
    }

    throw new A2aAdapterError(`A2A task did not complete before the reply timeout (state: ${state})`);
  }
}

interface ParsedA2aResponse {
  task?: A2aTask;
  error?: { code: number; message: string };
}

function parseA2aRpcResponse(v: unknown): ParsedA2aResponse | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const out: ParsedA2aResponse = {};

  const e = o["error"];
  if (e !== undefined && e !== null) {
    if (typeof e !== "object") return null;
    const eo = e as Record<string, unknown>;
    const code = eo["code"];
    const msg = eo["message"];
    if (typeof code !== "number" || typeof msg !== "string") return null;
    out.error = { code, message: msg };
    return out;
  }

  const r = o["result"];
  if (r !== undefined && r !== null) {
    if (typeof r !== "object") return null;
    const ro = r as Record<string, unknown>;
    const rawTask = ro["task"];
    if (rawTask !== undefined && rawTask !== null) {
      const task = parseA2aTask(rawTask);
      if (task === null) return null;
      out.task = task;
    }
  }
  return out;
}

function parseA2aTask(v: unknown): A2aTask | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const status = o["status"];
  if (typeof status !== "object" || status === null) return null;
  const so = status as Record<string, unknown>;
  const state = so["state"];
  if (typeof state !== "string") return null;

  const taskStatus: A2aTaskStatus = { state };
  const message = so["message"];
  if (typeof message === "object" && message !== null) {
    const mo = message as Record<string, unknown>;
    const parts = mo["parts"];
    if (Array.isArray(parts)) taskStatus.message = { parts: parts as Array<{ text?: unknown }> };
  }

  const task: A2aTask = { status: taskStatus };
  const id = o["id"];
  if (typeof id === "string") task.id = id;
  const contextId = o["contextId"];
  if (typeof contextId === "string") task.contextId = contextId;
  const artifacts = o["artifacts"];
  if (Array.isArray(artifacts)) {
    task.artifacts = (artifacts as unknown[]).map((a): A2aArtifact => {
      if (typeof a === "object" && a !== null && Array.isArray((a as Record<string, unknown>)["parts"])) {
        return { parts: (a as Record<string, unknown>)["parts"] as Array<{ text?: unknown }> };
      }
      return { parts: [] };
    });
  }
  return task;
}

function parseA2aGetTaskResponse(v: unknown): ParsedA2aResponse | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const out: ParsedA2aResponse = {};

  const e = o["error"];
  if (e !== undefined && e !== null) {
    if (typeof e !== "object") return null;
    const eo = e as Record<string, unknown>;
    const code = eo["code"];
    const msg = eo["message"];
    if (typeof code !== "number" || typeof msg !== "string") return null;
    out.error = { code, message: msg };
    return out;
  }

  // Unlike SendMessage, GetTask's result IS the task itself (not {task: ...}).
  const r = o["result"];
  if (r !== undefined && r !== null) {
    const task = parseA2aTask(r);
    if (task === null) return null;
    out.task = task;
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function firstPartText(parts: Array<{ text?: unknown }> | undefined): string | null {
  if (!parts) return null;
  for (const p of parts) {
    if (typeof p.text === "string" && p.text.length > 0) return p.text;
  }
  return null;
}
