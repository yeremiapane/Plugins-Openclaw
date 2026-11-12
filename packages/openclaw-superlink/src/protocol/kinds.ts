// SuperLink v1 kinds and directional ACL predicates; the Hub remains authoritative.

export const MessageKinds = [
  "QUESTION",
  "CLARIFICATION_RESPONSE",
  "CONVERSATION_CLOSE",
  "ANSWER",
  "CLARIFICATION_REQUEST",
  "ACK",
  "HEARTBEAT",
  "DELIVERY_STATUS",
  "ERROR",
  "SESSION_EXPIRED",
  "PEER_REVOKED",
  "NEW_CONVERSATION",
  "TOOL_EXECUTE",
] as const;

export type MessageKind = (typeof MessageKinds)[number];

const ownerKinds = new Set<MessageKind>(["QUESTION", "CLARIFICATION_RESPONSE", "CONVERSATION_CLOSE"]);
const peerKinds = new Set<MessageKind>(["ANSWER", "CLARIFICATION_REQUEST", "ACK", "HEARTBEAT"]);
const hubKinds = new Set<MessageKind>(["DELIVERY_STATUS", "ERROR", "SESSION_EXPIRED", "PEER_REVOKED"]);
const rejectedFromPeer = new Set<MessageKind>(["QUESTION", "NEW_CONVERSATION", "TOOL_EXECUTE"]);
const allKinds = new Set<MessageKind>(MessageKinds);

export function isKnownKind(k: string): k is MessageKind {
  return allKinds.has(k as MessageKind);
}

export function allowedFromOwner(k: MessageKind): boolean {
  return ownerKinds.has(k);
}

export function allowedFromPeer(k: MessageKind): boolean {
  return peerKinds.has(k);
}

export function allowedFromHub(k: MessageKind): boolean {
  return hubKinds.has(k);
}

export function explicitlyRejectedFromPeer(k: MessageKind): boolean {
  return rejectedFromPeer.has(k);
}

export function isConversationBound(k: MessageKind): boolean {
  if (k === "ACK" || k === "HEARTBEAT") return false;
  return isKnownKind(k);
}
