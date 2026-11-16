// Owner-side WebSocket subscriber for push-based conversation events.
// Connects to GET /v1/conversations/{id}/subscribe, authenticates with bearer,
// and resolves a promise when the answer (or error/timeout) arrives.

export interface OwnerWssConfig {
  hubBaseUrl: string;
  bearer: string;
}

export interface OwnerEventMessage {
  id: string;
  kind: string;
  text?: string;
  createdAt: string;
}

export interface OwnerEvent {
  type: "authenticated" | "state" | "answer" | "clarification_request" | "terminal" | "timeout" | "error";
  conversationId?: string;
  turnId?: string;
  peerId?: string;
  status?: string;
  text?: string;
  messages?: OwnerEventMessage[];
  reason?: string;
}

export interface WaitForAnswerResult {
  answered: boolean;
  text?: string | undefined;
  turnId?: string | undefined;
  peerId?: string | undefined;
  status?: string | undefined;
  messages?: OwnerEventMessage[] | undefined;
  timedOut?: boolean | undefined;
  clarificationRequested?: boolean | undefined;
  clarificationText?: string | undefined;
  error?: string | undefined;
}

const OWNER_SUBPROTOCOL = "superlink.owner.v1";

function httpToWs(httpUrl: string): string {
  return httpUrl.replace(/^http/, "ws");
}

interface InternalResult extends WaitForAnswerResult {
  // Set when the connection dropped at the transport level (ws "error"/"close"
  // with no prior definitive event) rather than via a real server-sent
  // business event. These are retried; everything else is final.
  transient?: boolean;
}

const RECONNECT_DELAY_MS = 2000;

function connectOnce(config: OwnerWssConfig, conversationId: string, timeoutMs: number): Promise<InternalResult> {
  const wsUrl = `${httpToWs(config.hubBaseUrl)}/v1/conversations/${conversationId}/subscribe`;

  return new Promise<InternalResult>((resolve) => {
    let resolved = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (ws: WebSocket) => {
      if (timer !== undefined) clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore
      }
    };

    const finish = (ws: WebSocket, result: InternalResult) => {
      if (resolved) return;
      resolved = true;
      cleanup(ws);
      resolve(result);
    };

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl, OWNER_SUBPROTOCOL);
    } catch {
      resolve({ answered: false, transient: true, error: "failed to create WebSocket connection" });
      return;
    }

    timer = setTimeout(() => {
      finish(ws, { answered: false, timedOut: true });
    }, timeoutMs);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ type: "auth", bearer: config.bearer }));
    });

    ws.addEventListener("message", (event: MessageEvent) => {
      let evt: OwnerEvent;
      try {
        evt = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) as OwnerEvent;
      } catch {
        return;
      }

      switch (evt.type) {
        case "authenticated":
          break;

        case "answer":
          finish(ws, {
            answered: true,
            text: evt.text,
            turnId: evt.turnId,
            peerId: evt.peerId,
            status: evt.status,
            messages: evt.messages,
          });
          break;

        case "clarification_request":
          finish(ws, {
            answered: false,
            clarificationRequested: true,
            clarificationText: evt.text,
            turnId: evt.turnId,
            peerId: evt.peerId,
            status: evt.status,
            messages: evt.messages,
          });
          break;

        case "terminal":
          finish(ws, {
            answered: false,
            status: evt.status,
            peerId: evt.peerId,
            messages: evt.messages,
            error: `conversation is ${evt.status}`,
          });
          break;

        case "timeout":
          finish(ws, { answered: false, timedOut: true });
          break;

        case "error":
          // Business-level error sent by the Hub (e.g. not found/unauthorized) — final, do not retry.
          finish(ws, { answered: false, error: evt.reason ?? "unknown error" });
          break;

        case "state":
          // Still waiting — the initial state shows no answer yet. Keep listening.
          break;
      }
    });

    // Transport-level drop with no definitive event yet: retryable, since the
    // underlying conversation/turn on the Hub is unaffected by a dead socket.
    ws.addEventListener("error", () => {
      finish(ws, { answered: false, transient: true, error: "WebSocket connection error" });
    });

    ws.addEventListener("close", () => {
      finish(ws, { answered: false, transient: true, error: "WebSocket closed unexpectedly" });
    });
  });
}

export async function waitForAnswer(
  config: OwnerWssConfig,
  conversationId: string,
  timeoutMs: number = 20 * 60 * 1000,
): Promise<WaitForAnswerResult> {
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { answered: false, timedOut: true };
    }

    const result = await connectOnce(config, conversationId, remaining);
    if (!result.transient) {
      const { transient, ...rest } = result;
      return rest;
    }

    const retryWait = deadline - Date.now();
    if (retryWait <= 0) {
      return { answered: false, timedOut: true };
    }
    await new Promise((r) => setTimeout(r, Math.min(RECONNECT_DELAY_MS, retryWait)));
    // Loop again: reconnecting re-authenticates and the Hub immediately
    // replays current state, so an answer that arrived while disconnected
    // is picked up right away instead of being lost.
  }
}
