// Maps native output to validated, conversation-bound peer envelopes.

import { validateEnvelope, type Envelope } from "../protocol/envelope.js";
import { allowedFromPeer, type MessageKind } from "../protocol/kinds.js";
import type { AttachStore } from "./attach-store.js";

export type NativeOutputKind = "answer" | "clarification_request";

export interface NativeOutput {
  kind: NativeOutputKind;
  conversationId: string;
  turnId?: string;
  replyTo?: string;
  payload?: Record<string, unknown>;
}

/** Answers validated inbound messages without initiating conversations. */
export interface NativeAdapter {
  handle(inbound: Envelope): Promise<NativeOutput> | NativeOutput;
}

export interface EnvelopeBuildDeps {
  now: () => number;
  newMessageId: () => string;
  attachStore?: AttachStore;
}

const KIND_BY_OUTPUT: Record<NativeOutputKind, MessageKind> = {
  answer: "ANSWER",
  clarification_request: "CLARIFICATION_REQUEST",
};

/** Convert native output to a validated peer envelope. */
export function buildPeerEnvelope(out: NativeOutput, deps: EnvelopeBuildDeps): Envelope {
  const type = KIND_BY_OUTPUT[out.kind];
  if (type === undefined) {
    throw new Error(`native adapter produced an unsupported kind: ${String(out.kind)}`);
  }
  // Prevent future map edits from emitting forbidden kinds.
  if (!allowedFromPeer(type)) {
    throw new Error(`kind ${type} is not peer-sendable`);
  }
  if (typeof out.conversationId !== "string" || out.conversationId.length === 0) {
    throw new Error("native adapter output requires a conversationId");
  }

  // Only answers for a known turn consume staged attachments.
  let payload = out.payload;
  if (type === "ANSWER" && out.turnId !== undefined && deps.attachStore !== undefined) {
    const attachments = deps.attachStore.list(out.conversationId, out.turnId);
    if (attachments.length > 0) {
      payload = { ...(payload ?? {}), attachments };
      deps.attachStore.clear(out.conversationId, out.turnId);
    }
  }

  const env: Envelope = {
    version: 1,
    messageId: deps.newMessageId(),
    type,
    conversationId: out.conversationId,
    timestamp: new Date(deps.now()).toISOString(),
  };
  if (out.turnId !== undefined) env.turnId = out.turnId;
  if (out.replyTo !== undefined) env.replyTo = out.replyTo;
  if (payload !== undefined) env.payload = payload;

  const v = validateEnvelope(env);
  if (!v.ok) throw new Error(`native adapter produced an invalid envelope: ${v.error}`);
  return v.value;
}

/** In-memory echo adapter for tests and development. */
export class InMemoryNativeAdapter implements NativeAdapter {
  handle(inbound: Envelope): NativeOutput {
    const asked = typeof inbound.payload?.["text"] === "string"
      ? (inbound.payload["text"] as string)
      : "";
    const out: NativeOutput = {
      kind: "answer",
      conversationId: inbound.conversationId ?? "",
      payload: { text: `echo: ${asked}` },
    };
    if (inbound.messageId) out.replyTo = inbound.messageId;
    if (inbound.turnId !== undefined) out.turnId = inbound.turnId;
    return out;
  }
}
