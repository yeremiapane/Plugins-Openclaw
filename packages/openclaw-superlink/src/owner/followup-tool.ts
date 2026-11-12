// Owner-only follow-up tool with before/after invocation freshness checks.
// Continues an EXISTING conversation — use this instead of superlink_ask once
// a conversationId is already open, so a slow-but-live peer turn is never
// mistaken for a dead one and re-asked as a brand-new conversation.

import type { OwnerIdentityProvider, ToolDefinition } from "../sdk/adapter.js";
import type { OpenClawHost } from "../sdk/adapter.js";
import type { AttachmentInput, OwnerConversations } from "./conversation.js";
import type { AskFollowUpResponse } from "../hub-client/types.js";

export const FOLLOWUP_TOOL_NAME = "superlink_followup";

export interface FollowUpToolDeps {
  conversations: OwnerConversations;
}

export interface FollowUpToolInput {
  conversationId: string;
  question: string;
  attachments?: AttachmentInput[];
}

function parseOneAttachmentInput(raw: unknown, index: number): AttachmentInput {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`superlink_followup: attachments[${index}] must be an object`);
  }
  const { mimeType, name, bytes } = raw as Record<string, unknown>;
  if (typeof mimeType !== "string" || mimeType.length === 0) {
    throw new Error(`superlink_followup: attachments[${index}].mimeType is required`);
  }
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error(`superlink_followup: attachments[${index}].bytes is required`);
  }
  if (name !== undefined && typeof name !== "string") {
    throw new Error(`superlink_followup: attachments[${index}].name must be a string`);
  }
  const input: AttachmentInput = { mimeType, bytes };
  if (typeof name === "string") input.name = name;
  return input;
}

function parseAttachmentsInput(raw: unknown): AttachmentInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error("superlink_followup: attachments must be an array");
  }
  return raw.map((entry, index) => parseOneAttachmentInput(entry, index));
}

function parseFollowUpInput(raw: unknown): FollowUpToolInput {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("superlink_followup: input must be an object with conversationId and question");
  }
  const { conversationId, question, attachments } = raw as Record<string, unknown>;
  if (typeof conversationId !== "string" || conversationId.length === 0) {
    throw new Error("superlink_followup: conversationId is required");
  }
  if (typeof question !== "string" || question.length === 0) {
    throw new Error("superlink_followup: question is required");
  }
  const parsedAttachments = parseAttachmentsInput(attachments);
  const input: FollowUpToolInput = { conversationId, question };
  if (parsedAttachments !== undefined) input.attachments = parsedAttachments;
  return input;
}

function assertCurrentOrRefuse(owner: OwnerIdentityProvider): void {
  try {
    owner.assertInvocationCurrent();
  } catch {
    throw new Error("superlink_followup: refused — invocation is no longer current");
  }
}

export function createFollowUpTool(deps: FollowUpToolDeps): ToolDefinition {
  return {
    name: FOLLOWUP_TOOL_NAME,
    description:
      "Add or refine a question on an ALREADY-OPEN conversation (requires an existing conversationId from " +
      "superlink_ask). Use this — never superlink_ask again — when you want to continue talking to a peer you " +
      "already asked. superlink_ask always opens a brand-new conversation, so re-calling it for the same topic " +
      "while waiting for an answer looks identical to the peer as an unrelated duplicate question, and can trip " +
      "the peer's per-conversation rate limits. If you're simply waiting for the peer's first answer, call " +
      "superlink_check instead — do not call this tool just to check status.",
    handler: async (raw: unknown, owner: OwnerIdentityProvider): Promise<AskFollowUpResponse> => {
      if (!owner.senderIsOwner()) {
        throw new Error("superlink_followup: refused — caller is not the authenticated owner");
      }
      assertCurrentOrRefuse(owner);
      const input = parseFollowUpInput(raw);
      const result = await deps.conversations.followUp(input);
      assertCurrentOrRefuse(owner);
      return result;
    },
  };
}

export function registerFollowUpTool(host: OpenClawHost, conversations: OwnerConversations): void {
  host.tools.registerTool(createFollowUpTool({ conversations }));
}
