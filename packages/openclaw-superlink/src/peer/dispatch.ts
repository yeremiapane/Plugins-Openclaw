// Contains asynchronous native dispatch and local-only failures.

import type { Envelope } from "../protocol/envelope.js";
import type { MessageKind } from "../protocol/kinds.js";
import type { PeerConnection } from "./wss-client.js";
import { buildPeerEnvelope, type EnvelopeBuildDeps, type NativeAdapter, type NativeOutput } from "./native-adapter.js";

// Conversation close must never produce a trailing answer.
const DISPATCHABLE_KINDS = new Set<MessageKind>(["QUESTION", "CLARIFICATION_RESPONSE"]);

export interface NativeDispatcherDeps {
  adapter: NativeAdapter;
  envelope: EnvelopeBuildDeps;
  onDispatchError?: (err: unknown, inbound: Envelope) => void;
  onDispatched?: (outbound: Envelope, inbound: Envelope) => void;
}

export function createNativeAdapterDispatcher(
  deps: NativeDispatcherDeps,
): (env: Envelope, conn: PeerConnection) => void {
  return function onInbound(inbound: Envelope, conn: PeerConnection): void {
    if (!DISPATCHABLE_KINDS.has(inbound.type)) return;
    void dispatch(inbound, conn, deps);
  };
}

async function dispatch(
  inbound: Envelope,
  conn: PeerConnection,
  deps: NativeDispatcherDeps,
): Promise<void> {
  let outbound: Envelope;
  try {
    const out = await deps.adapter.handle(inbound);
    outbound = buildPeerEnvelope(out, deps.envelope);
  } catch (err) {
    try {
      deps.onDispatchError?.(err, inbound);
    } catch {
    }
    const failureEnvelope = tryBuildFailureEnvelope(inbound, err, deps.envelope);
    if (failureEnvelope === null) return;
    outbound = failureEnvelope;
    try {
      conn.sendEnvelope(outbound);
    } catch (sendErr) {
      try {
        deps.onDispatchError?.(sendErr, inbound);
      } catch {
      }
    }
    return;
  }

  try {
    conn.sendEnvelope(outbound);
  } catch (err) {
    try {
      deps.onDispatchError?.(err, inbound);
    } catch {
    }
    return;
  }

  try {
    deps.onDispatched?.(outbound, inbound);
  } catch {
  }
}

/**
 * Last-resort reply so the Hub/owner sees a failure instead of total silence
 * (e.g. an A2A reply-timeout). Never rethrows; returns null if even this fails.
 */
function tryBuildFailureEnvelope(
  inbound: Envelope,
  err: unknown,
  envelope: EnvelopeBuildDeps,
): Envelope | null {
  const conversationId = inbound.conversationId;
  if (typeof conversationId !== "string" || conversationId.length === 0) return null;
  const message = err instanceof Error ? err.message : "unknown error";
  const out: NativeOutput = {
    kind: "answer",
    conversationId,
    payload: { text: `superlink peer error: ${message}` },
  };
  if (inbound.messageId) out.replyTo = inbound.messageId;
  if (inbound.turnId !== undefined) out.turnId = inbound.turnId;
  try {
    return buildPeerEnvelope(out, envelope);
  } catch {
    return null;
  }
}
