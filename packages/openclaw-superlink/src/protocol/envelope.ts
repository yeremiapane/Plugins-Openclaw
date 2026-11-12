// Wire validation only; transport identity remains authoritative for ACL.

import { isKnownKind, isConversationBound, type MessageKind } from "./kinds.js";

export const PROTOCOL_VERSION = 1;

const MAX_ID_LEN = 128;
const MAX_TYPE_LEN = 64;

export interface Envelope {
  version: 1;
  messageId: string;
  type: MessageKind;
  conversationId?: string;
  turnId?: string;
  replyTo?: string;
  fromPeerId?: string;
  targetPeerId?: string;
  timestamp: string;
  payload?: Record<string, unknown>;
}

export type ValidationResult =
  | { ok: true; value: Envelope }
  | { ok: false; error: string };

function fail(error: string): ValidationResult {
  return { ok: false, error };
}

function checkOptionalId(
  obj: Record<string, unknown>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (!(key in obj) || obj[key] === undefined || obj[key] === null) {
    return { ok: true, value: undefined };
  }
  const v = obj[key];
  if (typeof v !== "string") return { ok: false, error: `${key} must be a string` };
  if (v.length > MAX_ID_LEN) return { ok: false, error: `${key} exceeds ${MAX_ID_LEN} chars` };
  return { ok: true, value: v };
}

export function validateEnvelope(input: unknown): ValidationResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return fail("envelope must be a JSON object");
  }
  const obj = input as Record<string, unknown>;

  if (obj["version"] !== PROTOCOL_VERSION) return fail("version must be 1");

  const messageId = obj["messageId"];
  if (typeof messageId !== "string" || messageId.length === 0) {
    return fail("messageId is required");
  }
  if (messageId.length > MAX_ID_LEN) return fail(`messageId exceeds ${MAX_ID_LEN} chars`);

  const type = obj["type"];
  if (typeof type !== "string" || type.length === 0) return fail("type is required");
  if (type.length > MAX_TYPE_LEN) return fail(`type exceeds ${MAX_TYPE_LEN} chars`);
  if (!isKnownKind(type)) return fail(`unknown message kind: ${type}`);

  const timestamp = obj["timestamp"];
  if (typeof timestamp !== "string" || timestamp.length === 0) {
    return fail("timestamp is required");
  }

  const conversationId = checkOptionalId(obj, "conversationId");
  if (!conversationId.ok) return fail(conversationId.error);
  const turnId = checkOptionalId(obj, "turnId");
  if (!turnId.ok) return fail(turnId.error);
  const replyTo = checkOptionalId(obj, "replyTo");
  if (!replyTo.ok) return fail(replyTo.error);
  const fromPeerId = checkOptionalId(obj, "fromPeerId");
  if (!fromPeerId.ok) return fail(fromPeerId.error);
  const targetPeerId = checkOptionalId(obj, "targetPeerId");
  if (!targetPeerId.ok) return fail(targetPeerId.error);

  if (isConversationBound(type) && (conversationId.value === undefined || conversationId.value.length === 0)) {
    return fail(`conversationId is required for kind ${type}`);
  }

  let payload: Record<string, unknown> | undefined;
  if ("payload" in obj && obj["payload"] !== undefined && obj["payload"] !== null) {
    const p = obj["payload"];
    if (typeof p !== "object" || Array.isArray(p)) return fail("payload must be an object");
    payload = p as Record<string, unknown>;
  }

  const value: Envelope = {
    version: PROTOCOL_VERSION,
    messageId,
    type,
    timestamp,
  };
  if (conversationId.value !== undefined) value.conversationId = conversationId.value;
  if (turnId.value !== undefined) value.turnId = turnId.value;
  if (replyTo.value !== undefined) value.replyTo = replyTo.value;
  if (fromPeerId.value !== undefined) value.fromPeerId = fromPeerId.value;
  if (targetPeerId.value !== undefined) value.targetPeerId = targetPeerId.value;
  if (payload !== undefined) value.payload = payload;

  return { ok: true, value };
}
