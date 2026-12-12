// Validated peer WSS client with persisted identity only.

import type { KeyObject } from "node:crypto";
import { randomUUID } from "node:crypto";
import { sign } from "../crypto/keys.js";
import { peerAuthMessage } from "../crypto/messages.js";
import { validateEnvelope, type Envelope } from "../protocol/envelope.js";
import { allowedFromPeer, type MessageKind } from "../protocol/kinds.js";

const WS_OPEN = 1;

/** Required by the Hub; missing or different values fail the handshake. */
export const SUPERLINK_WS_SUBPROTOCOL = "superlink.v1";

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export type TimerHandle = unknown;
export interface TimerApi {
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(h: TimerHandle): void;
}

export interface BackoffConfig {
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface PeerConnectionConfig {
  hubBaseUrl: string;
  peerId: string;
  privateKey: KeyObject;
  heartbeatIntervalMs: number;
  backoff: BackoffConfig;
  webSocketFactory?: WebSocketFactory;
  timers?: TimerApi;
  now?: () => number;
  random?: () => number;
  newMessageId?: () => string;
  autoAck?: boolean;
  maxInboundFrameBytes?: number;
  onInbound?: (env: Envelope, conn: PeerConnection) => void;
  onInvalidInbound?: (reason: string) => void;
  onConnected?: (conn: PeerConnection) => void;
  /** The Hub nudged this peer ("poll for skill commands now"). Carries no data. */
  onWake?: () => void;
}

type Phase = "idle" | "awaiting_challenge" | "awaiting_connected" | "connected";

const DEFAULT_MAX_INBOUND_FRAME_BYTES = 65536;

// Only owner deliveries are acknowledged; control/transport frames are not.
const ACKABLE_INBOUND = new Set<MessageKind>([
  "QUESTION",
  "CLARIFICATION_RESPONSE",
  "CONVERSATION_CLOSE",
]);

/** Full-jitter exponential backoff bounded by maxDelayMs. */
export function nextBackoffDelayMs(
  attempt: number,
  cfg: BackoffConfig,
  random: () => number,
): number {
  const ceiling = Math.min(cfg.maxDelayMs, cfg.baseDelayMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}

export function connectUrl(hubBaseUrl: string): string {
  const base = hubBaseUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
  return `${base}/v1/peer/connect`;
}

function defaultWebSocketFactory(url: string): WebSocketLike {
  const WS = (
    globalThis as { WebSocket?: new (u: string, protocols?: string | string[]) => WebSocketLike }
  ).WebSocket;
  if (typeof WS !== "function") {
    throw new Error(
      "global WebSocket is unavailable; run on Node >=22 (or with --experimental-websocket). Refusing to add a WebSocket dependency.",
    );
  }
  return new WS(url, SUPERLINK_WS_SUBPROTOCOL);
}

const defaultTimers: TimerApi = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** Self-reconnecting peer connection with idempotent shutdown. */
export class PeerConnection {
  private readonly cfg: PeerConnectionConfig;
  private readonly factory: WebSocketFactory;
  private readonly timers: TimerApi;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly newId: () => string;
  private readonly maxInboundFrameBytes: number;

  private socket: WebSocketLike | null = null;
  private phase: Phase = "idle";
  private stopped = false;
  private attempt = 0;
  private heartbeatHandle: TimerHandle = null;
  private reconnectHandle: TimerHandle = null;
  private settled = false;

  constructor(cfg: PeerConnectionConfig) {
    this.cfg = cfg;
    this.factory = cfg.webSocketFactory ?? defaultWebSocketFactory;
    this.timers = cfg.timers ?? defaultTimers;
    this.now = cfg.now ?? Date.now;
    this.random = cfg.random ?? Math.random;
    this.newId = cfg.newMessageId ?? randomUUID;
    this.maxInboundFrameBytes = cfg.maxInboundFrameBytes ?? DEFAULT_MAX_INBOUND_FRAME_BYTES;
  }

  get state(): Phase {
    return this.phase;
  }

  start(): void {
    this.stopped = false;
    if (this.socket === null) this.openSocket();
  }

  stop(): void {
    this.stopped = true;
    this.clearHeartbeat();
    if (this.reconnectHandle !== null) {
      this.timers.clearTimeout(this.reconnectHandle);
      this.reconnectHandle = null;
    }
    this.closeSocket();
    this.phase = "idle";
  }

  sendEnvelope(env: Envelope): void {
    if (!allowedFromPeer(env.type)) {
      throw new Error(`peer must not send kind ${env.type}`);
    }
    const v = validateEnvelope(env);
    if (!v.ok) throw new Error(`refusing to send invalid envelope: ${v.error}`);
    if (this.socket === null || this.socket.readyState !== WS_OPEN || this.phase !== "connected") {
      throw new Error("peer connection is not open");
    }
    this.socket.send(JSON.stringify(v.value));
  }

  private openSocket(): void {
    this.settled = false;
    this.phase = "awaiting_challenge";
    const sock = this.factory(connectUrl(this.cfg.hubBaseUrl));
    this.socket = sock;
    sock.onopen = () => sock.send(JSON.stringify({ type: "hello", peerId: this.cfg.peerId }));
    sock.onmessage = (ev) => this.onFrame(ev.data);
    sock.onclose = () => this.onDisconnect();
    sock.onerror = () => this.onDisconnect();
  }

  private onFrame(data: unknown): void {
    const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : null;
    if (text === null) {
      this.fail("non-text frame");
      return;
    }
    if (Buffer.byteLength(text, "utf8") > this.maxInboundFrameBytes) {
      this.fail("oversized frame");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.fail("unparseable frame");
      return;
    }

    switch (this.phase) {
      case "awaiting_challenge":
        this.handleChallenge(parsed);
        return;
      case "awaiting_connected":
        this.handleConnected(parsed);
        return;
      case "connected":
        this.handleEnvelope(parsed);
        return;
      default:
        this.fail("frame in unexpected phase");
    }
  }

  private handleChallenge(parsed: unknown): void {
    const nonceB64 = readControl(parsed, "challenge", "nonce");
    if (nonceB64 === null) {
      this.fail("malformed challenge");
      return;
    }
    // Challenge nonce uses standard base64.
    const nonce = new Uint8Array(Buffer.from(nonceB64, "base64"));
    const signature = sign(this.cfg.privateKey, peerAuthMessage(this.cfg.peerId, nonce));
    this.phase = "awaiting_connected";
    this.socket?.send(
      JSON.stringify({ type: "proof", signature: Buffer.from(signature).toString("base64") }),
    );
  }

  private handleConnected(parsed: unknown): void {
    if (!isControlType(parsed, "connected")) {
      this.fail("expected connected frame");
      return;
    }
    this.phase = "connected";
    this.attempt = 0;
    this.scheduleHeartbeat();
    this.cfg.onConnected?.(this);
  }

  private handleEnvelope(parsed: unknown): void {
    // A wake-up is a control frame, not an envelope: no data, never acked.
    if (isControlType(parsed, "wake")) {
      try {
        this.cfg.onWake?.();
      } catch {
        // Caller callbacks cannot crash the socket loop.
      }
      return;
    }
    const v = validateEnvelope(parsed);
    if (!v.ok) {
      this.cfg.onInvalidInbound?.(v.error);
      return;
    }
    const env = v.value;
    if ((this.cfg.autoAck ?? true) && ACKABLE_INBOUND.has(env.type)) {
      try {
        this.sendAck(env);
      } catch {
        // Failed ACKs do not hide the delivered envelope; sender can retry.
      }
    }
    try {
      this.cfg.onInbound?.(env, this);
    } catch {
      // Caller callbacks cannot crash the socket loop.
    }
  }

  private sendAck(delivered: Envelope): void {
    const ack: Envelope = {
      version: 1,
      messageId: this.newId(),
      type: "ACK",
      replyTo: delivered.messageId,
      timestamp: new Date(this.now()).toISOString(),
    };
    this.sendEnvelope(ack);
  }

  private scheduleHeartbeat(): void {
    this.clearHeartbeat();
    this.heartbeatHandle = this.timers.setTimeout(() => {
      if (this.phase !== "connected") return;
      const hb: Envelope = {
        version: 1,
        messageId: this.newId(),
        type: "HEARTBEAT",
        timestamp: new Date(this.now()).toISOString(),
      };
      try {
        this.sendEnvelope(hb);
      } catch {
        // A send failure means the socket is gone; the close handler reconnects.
      }
      this.scheduleHeartbeat();
    }, this.cfg.heartbeatIntervalMs);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatHandle !== null) {
      this.timers.clearTimeout(this.heartbeatHandle);
      this.heartbeatHandle = null;
    }
  }

  private fail(_reason: string): void {
    this.onInvalidHandshake();
  }

  private onInvalidHandshake(): void {
    this.closeSocket();
    this.onDisconnect();
  }

  private onDisconnect(): void {
    if (this.settled) return; // onerror+onclose coalesced
    this.settled = true;
    this.clearHeartbeat();
    this.socket = null;
    this.phase = "idle";
    if (this.stopped) return;
    const delay = nextBackoffDelayMs(this.attempt, this.cfg.backoff, this.random);
    this.attempt += 1;
    this.reconnectHandle = this.timers.setTimeout(() => {
      this.reconnectHandle = null;
      if (!this.stopped) this.openSocket();
    }, delay);
  }

  private closeSocket(): void {
    const sock = this.socket;
    if (sock === null) return;
    this.socket = null;
    sock.onopen = null;
    sock.onmessage = null;
    sock.onclose = null;
    sock.onerror = null;
    try {
      sock.close();
    } catch {
    }
  }
}

function readControl(v: unknown, type: string, field: string): string | null {
  if (!isControlType(v, type)) return null;
  const val = (v as Record<string, unknown>)[field];
  return typeof val === "string" && val.length > 0 ? val : null;
}

function isControlType(v: unknown, type: string): boolean {
  return typeof v === "object" && v !== null && (v as Record<string, unknown>)["type"] === type;
}
