// Owner conversation mutations use fresh resource-bound guards.

import { createHash } from "node:crypto";
import type { HubClient } from "../hub-client/client.js";
import type {
  AnswerClarificationResponse,
  AskFollowUpResponse,
  OpenConversationResponse,
} from "../hub-client/types.js";
import type { LiveGuardSigner } from "./guard.js";
import { MAX_INLINE_ATTACHMENT_BYTES, type AttachmentRef } from "../protocol/attachment.js";

export function contentResource(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

function refsBind(refs: AttachmentRef[] | undefined): string {
  return (refs ?? []).map((ref) => `${ref.id ?? ""}:${ref.sha256}`).join(",");
}

export function turnResource(target: string, question: string, agentId: string | undefined, refs: AttachmentRef[] | undefined): string {
  return contentResource(target, question, refsBind(refs), agentId ?? "");
}

export interface OwnerConversationsDeps {
  client: HubClient;
  guard: LiveGuardSigner;
}

export interface AttachmentInput {
  mimeType: string;
  name?: string;
  bytes: Uint8Array;
}

export interface InitiateParams {
  peerId: string;
  question: string;
  attachments?: AttachmentInput[];
  agentId?: string | undefined;
}

export interface FollowUpParams {
  conversationId: string;
  question: string;
  attachments?: AttachmentInput[];
  agentId?: string | undefined;
}

export interface AnswerClarificationParams {
  clarificationMessageId: string;
  conversationId: string;
  requestId: string;
  answer: string;
}

export class OwnerConversations {
  readonly #client: HubClient;
  readonly #guard: LiveGuardSigner;

  constructor(deps: OwnerConversationsDeps) {
    this.#client = deps.client;
    this.#guard = deps.guard;
  }

  async initiate(params: InitiateParams): Promise<OpenConversationResponse> {
    const attachments = await resolveAttachments(this.#client, this.#guard, params.attachments, undefined);
    const lg = this.#guard.mint("conversation.initiate", turnResource(params.peerId, params.question, params.agentId, attachments));
    return this.#client.openConversation({
      peerId: params.peerId,
      question: params.question,
      ...(attachments !== undefined ? { attachments } : {}),
      ...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
      liveGuard: lg.proof,
    });
  }

  async followUp(params: FollowUpParams): Promise<AskFollowUpResponse> {
    const attachments = await resolveAttachments(this.#client, this.#guard, params.attachments, params.conversationId);
    const lg = this.#guard.mint("conversation.ask", turnResource(params.conversationId, params.question, params.agentId, attachments));
    return this.#client.askFollowUp(params.conversationId, {
      question: params.question,
      ...(attachments !== undefined ? { attachments } : {}),
      ...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
      liveGuard: lg.proof,
    });
  }

  answerClarification(params: AnswerClarificationParams): Promise<AnswerClarificationResponse> {
    const lg = this.#guard.mint(
      "clarification.answer",
      contentResource(params.clarificationMessageId, params.conversationId, params.requestId, params.answer),
    );
    return this.#client.answerClarification(params.clarificationMessageId, {
      conversationId: params.conversationId,
      requestId: params.requestId,
      answer: params.answer,
      liveGuard: lg.proof,
    });
  }
}

export async function resolveAttachments(
  client: HubClient,
  guard: LiveGuardSigner,
  attachments: AttachmentInput[] | undefined,
  conversationId: string | undefined,
): Promise<AttachmentRef[] | undefined> {
  if (attachments === undefined || attachments.length === 0) return undefined;
  const refs: AttachmentRef[] = [];
  for (const attachment of attachments) {
    const sha256 = createHash("sha256").update(attachment.bytes).digest("hex");
    if (attachment.bytes.length <= MAX_INLINE_ATTACHMENT_BYTES) {
      const ref: AttachmentRef = {
        mimeType: attachment.mimeType,
        sizeBytes: attachment.bytes.length,
        sha256,
        data: Buffer.from(attachment.bytes).toString("base64"),
      };
      if (attachment.name !== undefined) ref.name = attachment.name;
      refs.push(ref);
      continue;
    }
    if (conversationId === undefined) {
      throw new Error(
        "resolveAttachments: attachment exceeds the inline size limit and no conversation exists yet to upload it against — open the conversation first, then attach it via a follow-up",
      );
    }
    const lg = guard.mint("attachment.upload", contentResource(conversationId, sha256, attachment.name ?? "", attachment.mimeType));
    const uploaded = await client.uploadAttachment({
      bytes: attachment.bytes,
      mimeType: attachment.mimeType,
      ...(attachment.name !== undefined ? { name: attachment.name } : {}),
      sha256,
      conversationId,
      liveGuardToken: lg.token,
    });
    const ref: AttachmentRef = { id: uploaded.id, mimeType: attachment.mimeType, sizeBytes: attachment.bytes.length, sha256 };
    if (attachment.name !== undefined) ref.name = attachment.name;
    refs.push(ref);
  }
  return refs;
}
