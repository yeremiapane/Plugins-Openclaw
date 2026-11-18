// Read-only conversation status tool gated by owner identity.

import { createHash } from "node:crypto";
import type { OwnerIdentityProvider, ToolDefinition } from "../sdk/adapter.js";
import type { OpenClawHost } from "../sdk/adapter.js";
import type { OwnerCommands } from "./commands.js";
import type { MessageView } from "../hub-client/types.js";
import type { AttachmentRef } from "../protocol/attachment.js";
import type { OwnerAttachmentSink } from "./attachment-sink.js";
import type { ConversationTracker } from "./conversation-tracker.js";
import { waitForAnswer, type OwnerWssConfig, type WaitForAnswerResult } from "./wss-subscriber.js";

const MAX_CHECK_WAIT_MS = 10 * 60 * 1000;

export const CHECK_TOOL_NAME = "superlink_check";

export interface CheckToolDeps {
  commands: OwnerCommands;
  /** When unset, the latest answer's attachments are reported by metadata only (no local path). */
  attachmentSink?: OwnerAttachmentSink;
  /** Lets conversationId be omitted: falls back to the conversation last opened (per peer if peerId is given). */
  tracker?: ConversationTracker;
  /** Enables the opt-in "wait" mode (block on the WSS push until the peer answers). */
  wssConfig?: OwnerWssConfig;
  /** Test override: replaces the real WSS wait. */
  _waitFn?: (config: OwnerWssConfig, conversationId: string, timeoutMs: number) => Promise<WaitForAnswerResult>;
}

export interface CheckToolInput {
  conversationId: string;
  wait: boolean;
}

function parseCheckInput(raw: unknown, tracker: ConversationTracker | undefined): CheckToolInput {
  const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const { conversationId, peerId } = obj;
  // LLM tool callers often send booleans as strings ("true"); accept both.
  const wait = obj.wait === true || (typeof obj.wait === "string" && obj.wait.toLowerCase() === "true");
  if (typeof conversationId === "string" && conversationId.length > 0) {
    return { conversationId, wait };
  }
  // Recovery path: the ask tool's result (and so its conversationId) may have been lost to a
  // transport drop. Fall back to the conversation most recently opened with this peer, or overall.
  const tracked =
    typeof peerId === "string" && peerId.length > 0 ? tracker?.forPeer(peerId) : tracker?.latest();
  if (tracked !== undefined) return { conversationId: tracked.conversationId, wait };
  throw new Error("superlink_check: conversationId is required");
}

export interface CheckToolAttachment {
  name?: string;
  mimeType: string;
  sizeBytes: number;
  /** Local filesystem path, present only when an attachment sink is configured. */
  path?: string;
}

export interface CheckToolResult {
  peerId: string;
  messages: MessageView[];
  latestAnswerText?: string;
  latestAnswerAttachments?: CheckToolAttachment[];
  awaitingClarificationText?: string;
  stillWaiting: boolean;
}

async function resolveAnswerAttachments(
  conversationId: string,
  refs: AttachmentRef[],
  commands: OwnerCommands,
  sink: OwnerAttachmentSink | undefined,
): Promise<CheckToolAttachment[]> {
  const out: CheckToolAttachment[] = [];
  for (const ref of refs) {
    const attachment: CheckToolAttachment = { mimeType: ref.mimeType, sizeBytes: ref.sizeBytes };
    if (ref.name !== undefined) attachment.name = ref.name;

    if (sink) {
      const attachmentId = ref.id;
      const path = await sink.ensure(conversationId, attachmentId ?? ref.sha256, ref.name, ref.mimeType, async () => {
        const bytes = ref.data !== undefined ? Buffer.from(ref.data, "base64") : await downloadById(ref, commands);
        const actualSha256 = createHash("sha256").update(bytes).digest("hex");
        if (actualSha256 !== ref.sha256.toLowerCase()) {
          throw new Error(`superlink_check: attachment rejected — sha256 mismatch for ${ref.name ?? ref.id ?? "attachment"}`);
        }
        return bytes;
      });
      attachment.path = path.path;
    }
    out.push(attachment);
  }
  return out;
}

async function downloadById(ref: AttachmentRef, commands: OwnerCommands): Promise<Uint8Array> {
  if (ref.id === undefined) {
    throw new Error("superlink_check: attachment has inline data but no id — cannot download");
  }
  const downloaded = await commands.downloadAttachment(ref.id);
  return downloaded.bytes;
}

async function summarize(
  conversationId: string,
  peerId: string,
  messages: MessageView[],
  commands: OwnerCommands,
  sink: OwnerAttachmentSink | undefined,
): Promise<CheckToolResult> {
  let latestAnswerText: string | undefined;
  let latestAnswerAttachments: CheckToolAttachment[] | undefined;
  let awaitingClarificationText: string | undefined;
  for (const m of messages) {
    if (m.kind === "ANSWER") {
      latestAnswerText = m.text;
      awaitingClarificationText = undefined;
      latestAnswerAttachments =
        m.attachments && m.attachments.length > 0
          ? await resolveAnswerAttachments(conversationId, m.attachments, commands, sink)
          : undefined;
    } else if (m.kind === "CLARIFICATION_REQUEST") {
      awaitingClarificationText = m.text;
    } else if (m.kind === "CLARIFICATION_RESPONSE") {
      awaitingClarificationText = undefined;
    }
  }
  const result: CheckToolResult = {
    peerId,
    messages,
    stillWaiting: latestAnswerText === undefined,
  };
  if (latestAnswerText !== undefined) result.latestAnswerText = latestAnswerText;
  if (latestAnswerAttachments !== undefined) result.latestAnswerAttachments = latestAnswerAttachments;
  if (awaitingClarificationText !== undefined) result.awaitingClarificationText = awaitingClarificationText;
  return result;
}

export function createCheckTool(deps: CheckToolDeps): ToolDefinition {
  return {
    name: CHECK_TOOL_NAME,
    description:
      "Check the current status of a conversation. Use this for a ONE-SHOT status lookup — for example, " +
      "if superlink_ask timed out and the user later asks about the status, or to inspect messages in a " +
      "conversation after the answer was returned. Do NOT call this in a loop to poll for answers — " +
      "superlink_ask already waits and returns the answer directly. If stillWaiting: true, the peer has " +
      "not answered yet; inform the user and check again only if they ask. " +
      "RECOVERY: if superlink_ask failed or its result was lost (e.g. 'transport dropped'), or was refused " +
      "because the peer already has an open conversation, call this tool WITHOUT conversationId (optionally " +
      "with peerId) — it fetches the conversation last opened with that peer. Add wait: true to BLOCK (up to " +
      "10 minutes, via WebSocket push, not polling) until that conversation is answered — use it once after a " +
      "lost superlink_ask result instead of calling this tool repeatedly.",
    handler: async (raw: unknown, owner: OwnerIdentityProvider): Promise<CheckToolResult> => {
      if (!owner.senderIsOwner()) {
        throw new Error("superlink_check: refused — caller is not the authenticated owner");
      }
      const input = parseCheckInput(raw, deps.tracker);
      if (input.wait && deps.wssConfig !== undefined) {
        // Blocks on the WSS push; returns immediately if the answer already exists. Errors and
        // timeouts are non-fatal here: the listMessages below reports the real current state.
        const doWait = deps._waitFn ?? waitForAnswer;
        await doWait(deps.wssConfig, input.conversationId, MAX_CHECK_WAIT_MS).catch(() => undefined);
      }
      const resp = await deps.commands.listMessages(input.conversationId);
      return summarize(input.conversationId, resp.peerId, resp.messages, deps.commands, deps.attachmentSink);
    },
  };
}

export interface RegisterCheckToolOptions {
  attachmentSink?: OwnerAttachmentSink;
  tracker?: ConversationTracker;
  wssConfig?: OwnerWssConfig;
}

export function registerCheckTool(
  host: OpenClawHost,
  commands: OwnerCommands,
  opts: RegisterCheckToolOptions = {},
): void {
  host.tools.registerTool(
    createCheckTool({
      commands,
      ...(opts.attachmentSink ? { attachmentSink: opts.attachmentSink } : {}),
      ...(opts.tracker ? { tracker: opts.tracker } : {}),
      ...(opts.wssConfig ? { wssConfig: opts.wssConfig } : {}),
    }),
  );
}
