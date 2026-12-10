// Owner-only ask tool that initiates a conversation and WAITS for the peer's
// answer via WebSocket push. This eliminates the polling loop that previously
// required the agent to repeatedly call superlink_check, dramatically
// reducing API calls and token usage. There is no REST-polling fallback by
// design — if the WSS wait fails, the tool reports the failure rather than
// silently reintroducing a polling loop.

import type { OwnerIdentityProvider, ToolDefinition } from "../sdk/adapter.js";
import type { OpenClawHost } from "../sdk/adapter.js";
import type { AttachmentInput, OwnerConversations } from "./conversation.js";
import type { OpenConversationResponse } from "../hub-client/types.js";
import { HubError } from "../hub-client/client.js";
import type { ConversationTracker } from "./conversation-tracker.js";
import { waitForAnswer, type OwnerWssConfig, type WaitForAnswerResult } from "./wss-subscriber.js";

export const ASK_TOOL_NAME = "superlink_ask";

const DEFAULT_WAIT_TIMEOUT_MS = 20 * 60 * 1000;

export type WaitFn = (config: OwnerWssConfig, conversationId: string, timeoutMs: number) => Promise<WaitForAnswerResult>;

export interface AskToolDeps {
  conversations: OwnerConversations;
  wssConfig: OwnerWssConfig;
  waitTimeoutMs?: number;
  /** Remembers opened conversations so a lost tool result can be recovered. */
  tracker?: ConversationTracker;
  /** Test override: replaces the real WSS wait. */
  _waitFn?: WaitFn;
}

export interface AskToolInput {
  peerId: string;
  question: string;
  attachments?: AttachmentInput[];
}

export interface AskToolResult {
  conversationId: string;
  turnId: string;
  remoteContextId: string;
  answered: boolean;
  answerText?: string | undefined;
  stillWaiting?: boolean | undefined;
  timedOut?: boolean | undefined;
  clarificationRequested?: boolean | undefined;
  clarificationText?: string | undefined;
  error?: string | undefined;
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
  const timeoutMs = deps.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;

  return {
    name: ASK_TOOL_NAME,
    description:
      "Ask a paired peer a question and WAIT for their answer. This opens a new conversation, sends the " +
      "question to the peer, and blocks until the peer's answer arrives (typically 10–60 seconds). The " +
      "answer text is returned directly in the result — you do NOT need to call superlink_check afterwards. " +
      "If the peer takes longer than 20 minutes, the tool returns with timedOut: true; use superlink_check " +
      "to check the status later if the user asks. " +
      "ONE OPEN QUESTION PER PEER AT A TIME: do not call superlink_ask again for the SAME peerId while a " +
      "previous conversation with that peer is still unanswered. " +
      "If a report needs several pieces of information from one peer, ask them ONE AT A TIME in sequence. " +
      "To add or refine a question on a conversation you already opened, use superlink_followup instead.",
    handler: async (raw: unknown, owner: OwnerIdentityProvider): Promise<AskToolResult> => {
      if (!owner.senderIsOwner()) {
        throw new Error("superlink_ask: refused — caller is not the authenticated owner");
      }
      assertCurrentOrRefuse(owner);
      const input = parseAskInput(raw);
      let initResult: OpenConversationResponse;
      try {
        const agentId = owner.agentId?.();
        initResult = await deps.conversations.initiate(agentId !== undefined ? { ...input, agentId } : input);
      } catch (err) {
        if (err instanceof HubError && err.reason === "max_concurrent_turns") {
          const known = deps.tracker?.forPeer(input.peerId);
          const hint =
            known !== undefined
              ? `The open conversationId is "${known.conversationId}" — call superlink_check with it (or with no ` +
                "arguments) to fetch its answer."
              : "Use superlink_check on the existing conversationId.";
          throw new Error(
            "superlink_ask: refused — this peer already has an unanswered conversation open. " +
              "Do not open another one; wait for it to be answered before asking this peer anything else. " +
              hint,
          );
        }
        throw err;
      }
      // Record before waiting: if the tool result is lost in transit, the id is still recoverable.
      deps.tracker?.record(input.peerId, initResult.conversationId);
      assertCurrentOrRefuse(owner);

      // Wait for the answer via WebSocket push — no polling.
      const doWait = deps._waitFn ?? waitForAnswer;
      const waitResult = await doWait(deps.wssConfig, initResult.conversationId, timeoutMs);

      const result: AskToolResult = {
        conversationId: initResult.conversationId,
        turnId: initResult.turnId,
        remoteContextId: initResult.remoteContextId,
        answered: waitResult.answered,
      };
      if (waitResult.answered && waitResult.text !== undefined) {
        result.answerText = waitResult.text;
      }
      if (waitResult.timedOut) {
        result.timedOut = true;
        result.stillWaiting = true;
      }
      if (waitResult.clarificationRequested) {
        result.clarificationRequested = true;
        result.clarificationText = waitResult.clarificationText;
      }
      if (waitResult.error !== undefined) {
        result.error = waitResult.error;
      }
      return result;
    },
  };
}

export function registerAskTool(
  host: OpenClawHost,
  conversations: OwnerConversations,
  wssConfig: OwnerWssConfig,
  tracker?: ConversationTracker,
): void {
  host.tools.registerTool(createAskTool({ conversations, wssConfig, ...(tracker ? { tracker } : {}) }));
}
