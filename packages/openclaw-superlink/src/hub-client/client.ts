// Typed REST client with secret-free error normalization.

import type { KeyObject } from "node:crypto";
import { createHash } from "node:crypto";
import { sign } from "../crypto/keys.js";
import { peerAttachmentAuthMessage } from "../crypto/messages.js";
import type { AttachmentRef } from "../protocol/attachment.js";
import type {
  AnswerClarificationRequest,
  AnswerClarificationResponse,
  ApproveLocalRequest,
  ApproveOwnerRequest,
  ApproveOwnerResponse,
  AskFollowUpRequest,
  AskFollowUpResponse,
  DescribePeerRequest,
  DownloadAttachmentResult,
  LinkAskResponse,
  ListMessagesResponse,
  PeerLinkView,
  ListPairingsResponse,
  ListPeersResponse,
  MintInviteRequest,
  MintInviteResponse,
  OpenConversationRequest,
  OpenConversationResponse,
  PairingView,
  PeerView,
  ReasonRequest,
  RedeemRequest,
  RedeemResponse,
  StatusOkResponse,
  UploadAttachmentResponse,
  HealthIssueReport,
  ReportedAgent,
  AgentRuntime,
  SkillCommand,
  ClaimedSkillCommands,
} from "./types.js";

function withLimits(r: { commands?: SkillCommand[]; maxReadBytes?: number; pollSeconds?: number; writeEnabled?: boolean; autostart?: boolean }): ClaimedSkillCommands {
  const out: ClaimedSkillCommands = [...(r.commands ?? [])];
  if (typeof r.maxReadBytes === "number") out.maxReadBytes = r.maxReadBytes;
  if (typeof r.writeEnabled === "boolean") out.writeEnabled = r.writeEnabled;
  if (typeof r.pollSeconds === "number") out.pollSeconds = r.pollSeconds;
  if (typeof r.autostart === "boolean") out.autostart = r.autostart;
  return out;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type QuotaReason = "rate_limited" | "max_concurrent_turns" | "daily_request_cap";

export interface HubClientConfig {
  baseUrl: string;
  fetch?: FetchLike;
  bearer?: string;
  /** Backoff delays (ms) between retries of transient transport failures; [] disables retry. */
  retryDelaysMs?: readonly number[];
  /** Mints an owner live-guard token. Required to claim or finish skill commands. */
  guard?: (action: string, resource: string) => string;
}

/** Secret-free error for non-2xx and transport failures. */
export class HubError extends Error {
  readonly status: number;
  readonly title: string;
  readonly reason: QuotaReason | undefined;
  /** The admin's own wording when a link policy refused the call (not a quota reason). */
  readonly detail: string | undefined;
  constructor(status: number, title: string, reason?: QuotaReason, detail?: string) {
    super(`hub request failed: ${status} ${title}`);
    this.name = "HubError";
    this.status = status;
    this.title = title;
    this.reason = reason;
    this.detail = detail;
  }
}

// Must match Hub attachment headers.
const HEADER_ATTACHMENT_CONVERSATION_ID = "X-SuperLink-Attachment-Conversation-Id";
const HEADER_ATTACHMENT_MIME_TYPE = "X-SuperLink-Attachment-Mime-Type";
const HEADER_ATTACHMENT_NAME = "X-SuperLink-Attachment-Name";
const HEADER_ATTACHMENT_SHA256 = "X-SuperLink-Attachment-Sha256";
const HEADER_LIVE_GUARD_PROOF = "X-SuperLink-Live-Guard";

// Must match Hub peer-auth headers.
const HEADER_PEER_ID = "X-SuperLink-Peer-Id";
const HEADER_PEER_TIMESTAMP = "X-SuperLink-Timestamp";
const HEADER_PEER_SIGNATURE = "X-SuperLink-Signature";

const PEER_ATTACHMENT_PATH = "/v1/peer-attachments";
const PEER_AGENTS_PATH = "/v1/peer/agents";
const PEER_HEALTH_PATH = "/v1/peer/health";

// SHA-256 of an empty GET body; matches Go's sha256.Sum256(nil).
const EMPTY_BODY_SHA256 = createHash("sha256").update(Buffer.alloc(0)).digest();

export interface UploadAttachmentParams {
  bytes: Uint8Array;
  mimeType: string;
  name?: string;
  sha256: string;
  conversationId: string;
  liveGuardToken: string;
  bearer?: string;
}

export interface UploadPeerAttachmentParams {
  bytes: Uint8Array;
  mimeType: string;
  name?: string;
  sha256: string;
  conversationId: string;
  peerId: string;
  privateKey: KeyObject;
  now?: () => number;
}

export interface DownloadAttachmentAsPeerParams {
  id: string;
  peerId: string;
  privateKey: KeyObject;
  now?: () => number;
}

// Strict path-id allowlist blocks traversal; encodeURIComponent does not escape '.'.
const PATH_ID_RE = /^[A-Za-z0-9_-]+$/;

function assertPathId(id: string): void {
  if (!PATH_ID_RE.test(id)) throw new HubError(0, "invalid path identifier");
}

// Connection-establishment failures: the request provably never reached the Hub, so retrying
// is safe even for non-idempotent POSTs (no duplicate conversation can result).
const PRE_SEND_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [250, 750];

function errorCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.cause?.code ?? e?.code;
  return typeof code === "string" ? code : undefined;
}

/** GET is idempotent, so any transport failure may be retried. A POST only when it never left the host. */
function isRetryableTransportError(err: unknown, method: "GET" | "POST"): boolean {
  if (method === "GET") return true;
  const code = errorCode(err);
  return code !== undefined && PRE_SEND_ERROR_CODES.has(code);
}

interface RequestOptions {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  ids?: readonly string[];
  auth: boolean;
  bearer?: string | undefined;
  /** Minted again on each attempt. A single-use proof must not be replayed. */
  liveGuardMint?: () => string;
}

function skillFinishResource(id: string, ok: boolean, message: string, content: string): string {
  const flag = ok ? "true" : "false";
  const sum = createHash("sha256").update(`${id}\n${flag}\n${message}\n${content}`).digest("hex");
  return `finish:${id}:${sum}`;
}

function contentResource(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

/** Same bytes as the Hub's AgentReportResource: runtime, then sorted lowercased ids. */
function agentReportResource(runtime: string, agents: readonly ReportedAgent[]): string {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const agent of agents) {
    const id = agent.id.trim().toLowerCase();
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  ids.sort();
  return contentResource(runtime, ...ids);
}

function proofFromToken(token: string): { nonce: string; issuedAt: number; signature: string } {
  let parsed: { nonce?: unknown; issuedAt?: unknown; signature?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { nonce?: unknown; issuedAt?: unknown; signature?: unknown };
  } catch {
    throw new HubError(0, "owner key is required to claim or finish skill commands");
  }
  if (typeof parsed.nonce !== "string" || typeof parsed.issuedAt !== "number" || typeof parsed.signature !== "string") {
    throw new HubError(0, "owner key is required to claim or finish skill commands");
  }
  return { nonce: parsed.nonce, issuedAt: parsed.issuedAt, signature: parsed.signature };
}

/** Who is calling and with which key; every peer-signed call carries this. */
interface PeerCaller {
  peerId: string;
  privateKey: KeyObject;
}

export class HubClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly defaultBearer: string | undefined;
  private readonly retryDelaysMs: readonly number[];
  private readonly guard: ((action: string, resource: string) => string) | undefined;

  /** Open the owner's server-sent "a skill command was queued" stream. The caller reads and closes it. */
  openSkillWake(signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    if (this.defaultBearer) headers["Authorization"] = `Bearer ${this.defaultBearer}`;
    return this.fetchImpl(`${this.baseUrl}/v1/skill-commands/wake`, { method: "GET", headers, signal });
  }

  constructor(config: HubClientConfig) {
    if (!config.baseUrl) throw new Error("HubClient: baseUrl is required");
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    // Bind to preserve the global fetch's receiver when no override is given.
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init));
    this.defaultBearer = config.bearer;
    this.retryDelaysMs = config.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.guard = config.guard;
  }

  #skillExecToken(resource: string): string {
    if (!this.guard) throw new HubError(0, "owner key is required to claim or finish skill commands");
    return this.guard("skill.exec", resource);
  }

  mintInvite(body: MintInviteRequest, bearer?: string): Promise<MintInviteResponse> {
    return this.request<MintInviteResponse>({ method: "POST", path: "/v1/invites", body, auth: true, bearer });
  }

  redeem(body: RedeemRequest): Promise<RedeemResponse> {
    return this.request<RedeemResponse>({ method: "POST", path: "/v1/enroll/redeem", body, auth: false });
  }

  approveLocal(pairingId: string, body: ApproveLocalRequest): Promise<StatusOkResponse> {
    return this.request<StatusOkResponse>({
      method: "POST",
      path: `/v1/pairings/${pairingId}/approve-local`,
      ids: [pairingId],
      body,
      auth: false,
    });
  }

  approveOwner(pairingId: string, body: ApproveOwnerRequest, bearer?: string): Promise<ApproveOwnerResponse> {
    return this.request<ApproveOwnerResponse>({
      method: "POST",
      path: `/v1/pairings/${pairingId}/approve-owner`,
      ids: [pairingId],
      body,
      auth: true,
      bearer,
    });
  }

  reject(pairingId: string, body: ReasonRequest, bearer?: string): Promise<StatusOkResponse> {
    return this.request<StatusOkResponse>({
      method: "POST",
      path: `/v1/pairings/${pairingId}/reject`,
      ids: [pairingId],
      body,
      auth: true,
      bearer,
    });
  }

  listPairings(bearer?: string): Promise<ListPairingsResponse> {
    return this.request<ListPairingsResponse>({ method: "GET", path: "/v1/pairings", auth: true, bearer });
  }

  getPairing(pairingId: string, bearer?: string): Promise<PairingView> {
    return this.request<PairingView>({
      method: "GET",
      path: `/v1/pairings/${pairingId}`,
      ids: [pairingId],
      auth: true,
      bearer,
    });
  }

  listPeers(bearer?: string): Promise<ListPeersResponse> {
    return this.request<ListPeersResponse>({ method: "GET", path: "/v1/peers", auth: true, bearer });
  }

  revoke(peerId: string, body: ReasonRequest, bearer?: string): Promise<StatusOkResponse> {
    return this.request<StatusOkResponse>({
      method: "POST",
      path: `/v1/peers/${peerId}/revoke`,
      ids: [peerId],
      body,
      auth: true,
      bearer,
    });
  }

  updatePeerDescription(peerId: string, body: DescribePeerRequest, bearer?: string): Promise<PeerView> {
    return this.request<PeerView>({
      method: "POST",
      path: `/v1/peers/${peerId}/description`,
      ids: [peerId],
      body,
      auth: true,
      bearer,
    });
  }

  openConversation(body: OpenConversationRequest, bearer?: string): Promise<OpenConversationResponse> {
    return this.request<OpenConversationResponse>({
      method: "POST",
      path: "/v1/conversations",
      body,
      auth: true,
      bearer,
    });
  }

  askFollowUp(conversationId: string, body: AskFollowUpRequest, bearer?: string): Promise<AskFollowUpResponse> {
    return this.request<AskFollowUpResponse>({
      method: "POST",
      path: `/v1/conversations/${conversationId}/turns`,
      ids: [conversationId],
      body,
      auth: true,
      bearer,
    });
  }

  answerClarification(
    clarificationMessageId: string,
    body: AnswerClarificationRequest,
    bearer?: string,
  ): Promise<AnswerClarificationResponse> {
    return this.request<AnswerClarificationResponse>({
      method: "POST",
      path: `/v1/clarifications/${clarificationMessageId}/answer`,
      ids: [clarificationMessageId],
      body,
      auth: true,
      bearer,
    });
  }

  listMessages(conversationId: string, bearer?: string): Promise<ListMessagesResponse> {
    return this.request<ListMessagesResponse>({
      method: "GET",
      path: `/v1/conversations/${conversationId}/messages`,
      ids: [conversationId],
      auth: true,
      bearer,
    });
  }

  // Attachment routes use raw bodies instead of request<T>().
  async uploadAttachment(params: UploadAttachmentParams): Promise<UploadAttachmentResponse> {
    const bearer = params.bearer ?? this.defaultBearer;
    if (!bearer) throw new HubError(401, "missing owner bearer");
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/octet-stream",
      Authorization: `Bearer ${bearer}`,
      [HEADER_ATTACHMENT_CONVERSATION_ID]: params.conversationId,
      [HEADER_ATTACHMENT_MIME_TYPE]: params.mimeType,
      [HEADER_ATTACHMENT_SHA256]: params.sha256,
      [HEADER_LIVE_GUARD_PROOF]: params.liveGuardToken,
    };
    if (params.name !== undefined) headers[HEADER_ATTACHMENT_NAME] = params.name;

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/v1/attachments`, {
        method: "POST",
        headers,
        body: params.bytes,
      });
    } catch {
      throw new HubError(0, "transport error");
    }

    if (!res.ok) {
      const problem = await readProblem(res);
      throw new HubError(res.status, problem.title, problem.reason, problem.detail);
    }

    const text = await res.text();
    try {
      return JSON.parse(text) as UploadAttachmentResponse;
    } catch {
      throw new HubError(res.status, "malformed response body");
    }
  }

  /** Replace the owner's reported agent list shown on the dashboard map. */
  async reportOwnerAgents(agents: readonly ReportedAgent[], runtime?: AgentRuntime): Promise<{ count: number }> {
    const runtimeName = runtime ?? "openclaw";
    if (!this.guard) throw new HubError(0, "owner key is required to report agents");
    const liveGuard = proofFromToken(this.guard("agents.report", agentReportResource(runtimeName, agents)));
    return this.request<{ count: number }>({
      method: "POST",
      path: "/v1/agents",
      auth: true,
      body: runtime === undefined ? { agents, liveGuard } : { runtime, agents, liveGuard },
    });
  }

  /** Replace the health snapshot of the owner's own machine. */
  async reportOwnerHealth(issues: readonly HealthIssueReport[]): Promise<{ count: number }> {
    return this.request<{ count: number }>({ method: "POST", path: "/v1/health", auth: true, body: { issues } });
  }

  /** Claim the pending skill commands for one runtime of the owner's own machine. */
  async claimSkillCommands(runtime: AgentRuntime): Promise<ClaimedSkillCommands> {
    const r = await this.request<{ commands: SkillCommand[]; maxReadBytes?: number; pollSeconds?: number; writeEnabled?: boolean }>({
      method: "GET",
      path: `/v1/skill-commands/pending?runtime=${runtime}`,
      auth: true,
      liveGuardMint: () => this.#skillExecToken(`claim:${runtime}`),
    });
    return withLimits(r);
  }

  async finishSkillCommand(id: string, ok: boolean, message: string, content?: string): Promise<void> {
    const bodyContent = content ?? "";
    const liveGuard = proofFromToken(this.#skillExecToken(skillFinishResource(id, ok, message, bodyContent)));
    await this.request<unknown>({
      method: "POST",
      path: `/v1/skill-commands/${encodeURIComponent(id)}/result`,
      auth: true,
      body: content === undefined ? { ok, message, liveGuard } : { ok, message, content, liveGuard },
    });
  }

  /** Download an uploaded skill package as the owner. The response body is the gzip. */
  async downloadSkillPackage(id: string): Promise<Response> {
    assertPathId(id);
    if (!this.defaultBearer) throw new HubError(401, "missing owner bearer");
    return this.#rawGet(`/v1/skill-packages/${id}`, { Authorization: `Bearer ${this.defaultBearer}` });
  }

  /** Download an uploaded skill package as a peer (signed like every peer request). */
  async downloadPeerSkillPackage(params: { peerId: string; privateKey: KeyObject; id: string }): Promise<Response> {
    assertPathId(params.id);
    const ts = Math.floor(Date.now() / 1000);
    const path = `/v1/peer/skill-packages/${params.id}`;
    const signature = sign(params.privateKey, peerAttachmentAuthMessage(params.peerId, "GET", path, "", EMPTY_BODY_SHA256, ts));
    return this.#rawGet(path, {
      [HEADER_PEER_ID]: params.peerId,
      [HEADER_PEER_TIMESTAMP]: String(ts),
      [HEADER_PEER_SIGNATURE]: Buffer.from(signature).toString("base64"),
    });
  }

  async #rawGet(path: string, headers: Record<string, string>): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, { method: "GET", headers });
    } catch {
      throw new HubError(0, "transport error");
    }
    if (!res.ok) {
      const problem = await readProblem(res);
      throw new HubError(res.status, problem.title, problem.reason, problem.detail);
    }
    return res;
  }

  /** One signed peer request. JSON calls and raw attachment bodies both go through here. */
  async #peerFetch(p: {
    peerId: string;
    privateKey: KeyObject;
    method: "GET" | "POST";
    path: string;
    query?: string | undefined;
    body?: Uint8Array | string | undefined;
    bodySha256: Buffer;
    headers?: Record<string, string> | undefined;
    now?: (() => number) | undefined;
  }): Promise<Response> {
    const ts = Math.floor((p.now ?? Date.now)() / 1000);
    const rawQuery = (p.query ?? "").replace(/^\?/, "");
    const signature = sign(p.privateKey, peerAttachmentAuthMessage(p.peerId, p.method, p.path, rawQuery, p.bodySha256, ts));
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${p.path}${p.query ?? ""}`, {
        method: p.method,
        headers: {
          ...(p.headers ?? {}),
          [HEADER_PEER_ID]: p.peerId,
          [HEADER_PEER_TIMESTAMP]: String(ts),
          [HEADER_PEER_SIGNATURE]: Buffer.from(signature).toString("base64"),
        },
        ...(p.body === undefined ? {} : { body: p.body }),
      });
    } catch {
      throw new HubError(0, "transport error");
    }
    if (!res.ok) {
      const problem = await readProblem(res);
      throw new HubError(res.status, problem.title, problem.reason, problem.detail);
    }
    return res;
  }

  /** Peer-signed JSON call (a peer can only act for itself). */
  async #peerCall<T>(p: { peerId: string; privateKey: KeyObject; method: "GET" | "POST"; path: string; query?: string | undefined; body?: unknown; now?: (() => number) | undefined }): Promise<T> {
    const body = p.body === undefined ? "" : JSON.stringify(p.body);
    const res = await this.#peerFetch({
      peerId: p.peerId,
      privateKey: p.privateKey,
      method: p.method,
      path: p.path,
      query: p.query,
      body: body === "" ? undefined : body,
      bodySha256: createHash("sha256").update(body).digest(),
      headers: { Accept: "application/json", ...(body === "" ? {} : { "Content-Type": "application/json" }) },
      now: p.now,
    });
    return readJSON<T>(res);
  }

  /** The peers this machine may talk to (admin-authored links). */
  async listPeerLinks(params: PeerCaller): Promise<PeerLinkView[]> {
    const r = await this.#peerCall<{ peers: PeerLinkView[] }>({ ...params, method: "GET", path: "/v1/peer/links" });
    return r.peers;
  }

  /** Start a conversation with a linked peer. The Hub refuses unless the admin allowed this direction. */
  peerLinkAsk(params: PeerCaller & { toPeerId: string; question: string; fromAgent?: string; toAgent?: string; attachments?: readonly AttachmentRef[] }): Promise<LinkAskResponse> {
    assertPathId(params.toPeerId);
    return this.#peerCall<LinkAskResponse>({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "POST",
      path: "/v1/peer/links/ask",
      body: {
        toPeerId: params.toPeerId,
        question: params.question,
        ...(params.fromAgent ? { fromAgent: params.fromAgent } : {}),
        ...(params.toAgent ? { toAgent: params.toAgent } : {}),
        ...(params.attachments?.length ? { attachments: params.attachments } : {}),
      },
    });
  }

  peerLinkFollowUp(params: PeerCaller & { conversationId: string; question: string; attachments?: readonly AttachmentRef[] }): Promise<{ conversationId: string; turnId: string }> {
    assertPathId(params.conversationId);
    return this.#peerCall<{ conversationId: string; turnId: string }>({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "POST",
      path: `/v1/peer/links/conversations/${params.conversationId}/ask`,
      body: { question: params.question, ...(params.attachments?.length ? { attachments: params.attachments } : {}) },
    });
  }

  /** Answer a clarification question the linked peer raised in a conversation this peer started. */
  async peerLinkClarify(params: PeerCaller & { conversationId: string; clarificationId: string; answer: string }): Promise<void> {
    assertPathId(params.conversationId);
    assertPathId(params.clarificationId);
    await this.#peerCall<unknown>({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "POST",
      path: `/v1/peer/links/conversations/${params.conversationId}/clarify`,
      body: { clarificationId: params.clarificationId, answer: params.answer },
    });
  }

  /** Store a file on a link conversation so a follow-up can reference it by id. */
  async uploadLinkAttachment(params: PeerCaller & { conversationId: string; mimeType: string; name: string; bytes: Uint8Array; sha256: string }): Promise<UploadAttachmentResponse> {
    assertPathId(params.conversationId);
    const res = await this.#peerFetch({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "POST",
      path: `/v1/peer/links/conversations/${params.conversationId}/attachments`,
      body: params.bytes,
      bodySha256: Buffer.from(params.sha256, "hex"),
      headers: {
        Accept: "application/json",
        "Content-Type": "application/octet-stream",
        [HEADER_ATTACHMENT_MIME_TYPE]: params.mimeType,
        [HEADER_ATTACHMENT_SHA256]: params.sha256,
        [HEADER_ATTACHMENT_NAME]: params.name,
      },
    });
    return readJSON(res);
  }

  /** Fetch a file the linked peer attached to an answer in a conversation this peer started. */
  async downloadLinkAttachment(params: PeerCaller & { conversationId: string; attachmentId: string }): Promise<DownloadAttachmentResult> {
    assertPathId(params.conversationId);
    assertPathId(params.attachmentId);
    const res = await this.#peerFetch({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "GET",
      path: `/v1/peer/links/conversations/${params.conversationId}/attachments/${params.attachmentId}`,
      bodySha256: EMPTY_BODY_SHA256,
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, mimeType: res.headers.get("Content-Type") ?? "", sizeBytes: bytes.length };
  }

  peerLinkMessages(params: PeerCaller & { conversationId: string }): Promise<ListMessagesResponse> {
    assertPathId(params.conversationId);
    return this.#peerCall<ListMessagesResponse>({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "GET",
      path: `/v1/peer/links/conversations/${params.conversationId}`,
    });
  }

  async claimPeerSkillCommands(params: { peerId: string; privateKey: KeyObject; runtime: AgentRuntime }): Promise<ClaimedSkillCommands> {
    const r = await this.#peerCall<{ commands: SkillCommand[]; maxReadBytes?: number; pollSeconds?: number; writeEnabled?: boolean; autostart?: boolean }>({
      ...params,
      method: "GET",
      path: "/v1/peer/skill-commands/pending",
      query: `?runtime=${params.runtime}`,
    });
    return withLimits(r);
  }

  /** Tell the Hub what this machine's autostart service looks like (installed | removed | unavailable | error). */
  async reportPeerServiceState(params: { peerId: string; privateKey: KeyObject; state: string }): Promise<void> {
    await this.#peerCall<unknown>({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "POST",
      path: "/v1/peer/service-state",
      body: { state: params.state },
    });
  }

  async finishPeerSkillCommand(params: { peerId: string; privateKey: KeyObject; id: string; ok: boolean; message: string; content?: string | undefined }): Promise<void> {
    await this.#peerCall<unknown>({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "POST",
      path: `/v1/peer/skill-commands/${encodeURIComponent(params.id)}/result`,
      body: params.content === undefined ? { ok: params.ok, message: params.message } : { ok: params.ok, message: params.message, content: params.content },
    });
  }

  /** Replace this peer's reported agent list. Signed like a peer upload, so a peer can only describe itself. */
  async reportPeerAgents(params: {
    peerId: string;
    privateKey: KeyObject;
    agents: readonly ReportedAgent[];
    runtime?: AgentRuntime;
    now?: () => number;
  }): Promise<{ count: number }> {
    return this.#peerCall<{ count: number }>({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "POST",
      path: PEER_AGENTS_PATH,
      body: params.runtime === undefined ? { agents: params.agents } : { runtime: params.runtime, agents: params.agents },
      now: params.now,
    });
  }

  /** Replace this peer's health snapshot. Signed like a peer upload, so a peer can only describe itself. */
  async reportPeerHealth(params: { peerId: string; privateKey: KeyObject; issues: readonly HealthIssueReport[]; now?: () => number }): Promise<{ count: number }> {
    return this.#peerCall<{ count: number }>({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "POST",
      path: PEER_HEALTH_PATH,
      body: { issues: params.issues },
      now: params.now,
    });
  }

  async uploadPeerAttachment(params: UploadPeerAttachmentParams): Promise<UploadAttachmentResponse> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/octet-stream",
      [HEADER_ATTACHMENT_CONVERSATION_ID]: params.conversationId,
      [HEADER_ATTACHMENT_MIME_TYPE]: params.mimeType,
      [HEADER_ATTACHMENT_SHA256]: params.sha256,
    };
    if (params.name !== undefined) headers[HEADER_ATTACHMENT_NAME] = params.name;
    const res = await this.#peerFetch({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "POST",
      path: PEER_ATTACHMENT_PATH,
      body: params.bytes,
      bodySha256: Buffer.from(params.sha256, "hex"),
      headers,
      now: params.now,
    });
    return readJSON(res);
  }

  async downloadAttachment(id: string, bearer?: string): Promise<DownloadAttachmentResult> {
    assertPathId(id);
    const b = bearer ?? this.defaultBearer;
    if (!b) throw new HubError(401, "missing owner bearer");
    const headers: Record<string, string> = { Authorization: `Bearer ${b}` };

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/v1/attachments/${id}`, { method: "GET", headers });
    } catch {
      throw new HubError(0, "transport error");
    }

    if (!res.ok) {
      const problem = await readProblem(res);
      throw new HubError(res.status, problem.title, problem.reason, problem.detail);
    }

    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const mimeType = res.headers.get("Content-Type") ?? "";
    const declaredLength = res.headers.get("Content-Length");
    const sizeBytes =
      declaredLength !== null && Number.isFinite(Number(declaredLength)) ? Number(declaredLength) : bytes.length;
    return { bytes, mimeType, sizeBytes };
  }

  async downloadAttachmentAsPeer(params: DownloadAttachmentAsPeerParams): Promise<DownloadAttachmentResult> {
    assertPathId(params.id);
    const res = await this.#peerFetch({
      peerId: params.peerId,
      privateKey: params.privateKey,
      method: "GET",
      path: `/v1/attachments/${params.id}`,
      bodySha256: EMPTY_BODY_SHA256,
      now: params.now,
    });
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const mimeType = res.headers.get("Content-Type") ?? "";
    const declaredLength = res.headers.get("Content-Length");
    const sizeBytes =
      declaredLength !== null && Number.isFinite(Number(declaredLength)) ? Number(declaredLength) : bytes.length;
    return { bytes, mimeType, sizeBytes };
  }

  private async request<T>(opts: RequestOptions): Promise<T> {
    if (opts.ids) for (const id of opts.ids) assertPathId(id);
    const headers: Record<string, string> = { Accept: "application/json" };
    let serialisedBody: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serialisedBody = JSON.stringify(opts.body);
    }
    if (opts.auth) {
      const bearer = opts.bearer ?? this.defaultBearer;
      if (!bearer) throw new HubError(401, "missing owner bearer");
      headers["Authorization"] = `Bearer ${bearer}`;
    }
    const init: RequestInit = { method: opts.method, headers };
    if (serialisedBody !== undefined) init.body = serialisedBody;

    // Retry transient transport failures with short backoff. HTTP error responses are never retried.
    // A live-guard proof is single-use, so it is minted per attempt and an error after the
    // request may have left the machine is not retried: the Hub may already have spent it.
    let res: Response | undefined;
    for (let attempt = 0; res === undefined; attempt++) {
      if (opts.liveGuardMint) headers[HEADER_LIVE_GUARD_PROOF] = opts.liveGuardMint();
      try {
        res = await this.fetchImpl(this.baseUrl + opts.path, init);
      } catch (err) {
        const delay = this.retryDelaysMs[attempt];
        const retryable = opts.liveGuardMint
          ? errorCode(err) !== undefined && PRE_SEND_ERROR_CODES.has(errorCode(err)!)
          : isRetryableTransportError(err, opts.method);
        if (delay === undefined || !retryable) {
          throw new HubError(0, "transport error");
        }
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }

    if (!res.ok) {
      const problem = await readProblem(res);
      throw new HubError(res.status, problem.title, problem.reason, problem.detail);
    }

    const text = await res.text();
    if (text.length === 0) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new HubError(res.status, "malformed response body");
    }
  }
}

// Return only allowlisted error metadata.
async function readJSON<T>(res: Response): Promise<T> {
  try {
    return JSON.parse(await res.text()) as T;
  } catch {
    throw new HubError(res.status, "malformed response body");
  }
}

async function readProblem(res: Response): Promise<{ title: string; reason?: QuotaReason; detail?: string }> {
  try {
    const text = await res.text();
    if (text.length > 0) {
      const parsed = JSON.parse(text) as { title?: unknown; reason?: unknown };
      const title = typeof parsed.title === "string" && parsed.title.length > 0
        ? parsed.title
        : res.statusText || "error";
      const reason = isQuotaReason(parsed.reason) ? parsed.reason : undefined;
      const detail = reason === undefined && typeof parsed.reason === "string"
        ? parsed.reason.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200)
        : "";
      return { title, ...(reason === undefined ? {} : { reason }), ...(detail === "" ? {} : { detail }) };
    }
  } catch {
  }
  return { title: res.statusText || "error" };
}

function isQuotaReason(value: unknown): value is QuotaReason {
  return value === "rate_limited" || value === "max_concurrent_turns" || value === "daily_request_cap";
}
