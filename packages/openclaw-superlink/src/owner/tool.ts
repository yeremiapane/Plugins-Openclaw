// Owner-only ask tool with before/after invocation freshness checks.

import type { OwnerIdentityProvider, ToolDefinition } from "../sdk/adapter.js";
import type { OpenClawHost } from "../sdk/adapter.js";
import type { AttachmentInput, OwnerConversations } from "./conversation.js";
import type { OpenConversationResponse } from "../hub-client/types.js";

export const ASK_TOOL_NAME = "superlink_ask";

export interface AskToolDeps {
  conversations: OwnerConversations;
}

export interface AskToolInput {
  peerId: string;
  question: string;
  attachments?: AttachmentInput[];
}

function parseOneAttachmentInput(raw: unknown, index: number): AttachmentInput {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`superlink_ask: attachments[${index}] must be an object`);
  }
  const { mimeType, name, bytes } = raw as Record<string, unknown>;
  if (typeof mimeType !== "string" || mimeType.length === 0) {
    throw new Error(`superlink_ask: attachments[${index}].mimeType is required`);
  }
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error(`superlink_ask: attachments[${index}].bytes is required`);
  }
  if (name !== undefined && typeof name !== "string") {
    throw new Error(`superlink_ask: attachments[${index}].name must be a string`);
  }
  const input: AttachmentInput = { mimeType, bytes };
  if (typeof name === "string") input.name = name;
  return input;
}

function parseAttachmentsInput(raw: unknown): AttachmentInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error("superlink_ask: attachments must be an array");
  }
  return raw.map((entry, index) => parseOneAttachmentInput(entry, index));
}

function parseAskInput(raw: unknown): AskToolInput {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("superlink_ask: input must be an object with peerId and question");
  }
  const { peerId, question, attachments } = raw as Record<string, unknown>;
  if (typeof peerId !== "string" || peerId.length === 0) {
    throw new Error("superlink_ask: peerId is required");
  }
  if (typeof question !== "string" || question.length === 0) {
    throw new Error("superlink_ask: question is required");
  }
  const parsedAttachments = parseAttachmentsInput(attachments);
  const input: AskToolInput = { peerId, question };
  if (parsedAttachments !== undefined) input.attachments = parsedAttachments;
  return input;
}

function assertCurrentOrRefuse(owner: OwnerIdentityProvider): void {
  try {
    owner.assertInvocationCurrent();
  } catch {
    throw new Error("superlink_ask: refused — invocation is no longer current");
  }
}

export function createAskTool(deps: AskToolDeps): ToolDefinition {
  return {
    name: ASK_TOOL_NAME,
    description:
      "Ask a paired peer a question as the authenticated owner. This opens a BRAND-NEW conversation and " +
      "returns immediately with a conversationId — it does NOT wait for the peer's answer, which can take " +
      "minutes because it triggers real inference on the remote host. After calling this, poll " +
      "superlink_check with the returned conversationId to get the answer; do not call superlink_ask again " +
      "for the same or a related question while waiting, since each call opens an unrelated conversation. " +
      "To add or refine a question on a conversation you already opened, use superlink_followup instead.",
    handler: async (raw: unknown, owner: OwnerIdentityProvider): Promise<OpenConversationResponse> => {
      if (!owner.senderIsOwner()) {
        throw new Error("superlink_ask: refused — caller is not the authenticated owner");
      }
      assertCurrentOrRefuse(owner);
      const input = parseAskInput(raw);
      const result = await deps.conversations.initiate(input);
      assertCurrentOrRefuse(owner);
      return result;
    },
  };
}

export function registerAskTool(host: OpenClawHost, conversations: OwnerConversations): void {
  host.tools.registerTool(createAskTool({ conversations }));
}
