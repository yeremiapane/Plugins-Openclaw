import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ed25519FromSeed, verify } from "../crypto/keys.js";
import { peerAuthMessage } from "../crypto/messages.js";
import type { Envelope } from "../protocol/envelope.js";
import {
  PeerConnection,
  SUPERLINK_WS_SUBPROTOCOL,
  connectUrl,
  nextBackoffDelayMs,
  type PeerConnectionConfig,
  type TimerApi,
  type TimerHandle,
  type WebSocketLike,
} from "./wss-client.js";

class FakeWebSocket implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.onopen?.();
  }
  deliver(obj: unknown): void {
    this.onmessage?.({ data: typeof obj === "string" ? obj : JSON.stringify(obj) });
  }
  fireClose(): void {
    this.onclose?.({});
  }
  fireError(): void {
    this.onerror?.();
  }
  parsedSent(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

interface FakeTimer {
  fn: () => void;
  ms: number;
  id: number;
}
class FakeTimers implements TimerApi {
  pending: FakeTimer[] = [];
  private seq = 0;
  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = ++this.seq;
    this.pending.push({ fn, ms, id });
    return id;
  }
  clearTimeout(h: TimerHandle): void {
    this.pending = this.pending.filter((p) => p.id !== h);
  }
  fire(predicate: (t: FakeTimer) => boolean): void {
    const idx = this.pending.findIndex(predicate);
    if (idx === -1) throw new Error("no matching timer");
    const [t] = this.pending.splice(idx, 1);
    t!.fn();
  }
}

function makeFactory(sockets: FakeWebSocket[]) {
  return (url: string): WebSocketLike => {
    const s = new FakeWebSocket(url);
    sockets.push(s);
    return s;
  };
}

const PEER_ID = "peer-01JBVZ";
const SEED = new Uint8Array(32).fill(7);

function newConn(
  sockets: FakeWebSocket[],
  timers: FakeTimers,
  extra: Partial<PeerConnectionConfig> = {},
): { conn: PeerConnection; inbound: Envelope[]; invalid: string[] } {
  const pair = ed25519FromSeed(SEED);
  const inbound: Envelope[] = [];
  const invalid: string[] = [];
  const conn = new PeerConnection({
    hubBaseUrl: "https://hub.example.com",
    peerId: PEER_ID,
    privateKey: pair.privateKey,
    heartbeatIntervalMs: 1000,
    backoff: { baseDelayMs: 100, maxDelayMs: 2000 },
    webSocketFactory: makeFactory(sockets),
    timers,
    now: () => 1_700_000_000_000,
    random: () => 0.5,
    newMessageId: () => "generated-id",
    onInbound: (env) => inbound.push(env),
    onInvalidInbound: (reason) => invalid.push(reason),
    ...extra,
  });
  return { conn, inbound, invalid };
}

function handshake(sock: FakeWebSocket, nonce: Uint8Array): void {
  sock.open();
  sock.deliver({ type: "challenge", nonce: Buffer.from(nonce).toString("base64") });
  sock.deliver({ type: "connected" });
}

test("connectUrl maps http(s) base to a ws(s) connect endpoint", () => {
  assert.equal(connectUrl("https://hub.example.com"), "wss://hub.example.com/v1/peer/connect");
  assert.equal(connectUrl("http://localhost:8080/"), "ws://localhost:8080/v1/peer/connect");
});

test("the default WebSocket factory offers the superlink.v1 subprotocol (Hub requires it or rejects the handshake)", () => {
  const calls: Array<{ url: string; protocols: unknown }> = [];
  class SpyWebSocket implements WebSocketLike {
    readyState = 1;
    onopen: ((ev?: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;
    onerror: ((ev?: unknown) => void) | null = null;
    constructor(url: string, protocols?: unknown) {
      calls.push({ url, protocols });
    }
    send(): void {}
    close(): void {
      this.readyState = 3;
    }
  }
  const original = (globalThis as { WebSocket?: unknown }).WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = SpyWebSocket;
  try {
    const pair = ed25519FromSeed(SEED);
    const conn = new PeerConnection({
      hubBaseUrl: "https://hub.example.com",
      peerId: PEER_ID,
      privateKey: pair.privateKey,
      heartbeatIntervalMs: 1000,
      backoff: { baseDelayMs: 100, maxDelayMs: 2000 },
    });
    conn.start();
    assert.equal(calls.length, 1, "the default factory constructed exactly one socket");
    assert.equal(calls[0]!.url, "wss://hub.example.com/v1/peer/connect");
    assert.equal(
      calls[0]!.protocols,
      SUPERLINK_WS_SUBPROTOCOL,
      "the Hub closes with StatusPolicyViolation unless this exact subprotocol is offered",
    );
    conn.stop();
  } finally {
    (globalThis as { WebSocket?: unknown }).WebSocket = original;
  }
});

test("handshake proof verifies under the matching pubkey over peerAuthMessage(peerId, std-nonce)", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  const { conn } = newConn(sockets, timers);
  const pub = ed25519FromSeed(SEED).publicKey;
  conn.start();
  const sock = sockets[0]!;
  const nonce = new Uint8Array(randomBytes(24));

  sock.open();
  assert.deepEqual(sock.parsedSent()[0], { type: "hello", peerId: PEER_ID });

  sock.deliver({ type: "challenge", nonce: Buffer.from(nonce).toString("base64") });
  const proof = sock.parsedSent()[1]!;
  assert.equal(proof["type"], "proof");
  const sig = new Uint8Array(Buffer.from(proof["signature"] as string, "base64"));
  assert.ok(verify(pub, peerAuthMessage(PEER_ID, nonce), sig), "proof signature must verify");

  sock.deliver({ type: "connected" });
  assert.equal(conn.state, "connected");
  conn.stop();
});

test("invalid inbound envelope is dropped fail-closed, never forwarded", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  const { conn, inbound, invalid } = newConn(sockets, timers);
  conn.start();
  const sock = sockets[0]!;
  handshake(sock, new Uint8Array(16));

  sock.deliver({ version: 2, messageId: "x", type: "ANSWER", timestamp: "t" });
  sock.deliver({ messageId: "y" });
  assert.equal(inbound.length, 0, "no invalid frame reaches onInbound");
  assert.equal(invalid.length, 2, "both invalid frames observed");
  conn.stop();
});

test("peer refuses to send QUESTION / NEW_CONVERSATION / TOOL_EXECUTE", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  const { conn } = newConn(sockets, timers);
  conn.start();
  const sock = sockets[0]!;
  handshake(sock, new Uint8Array(16));
  const sentBefore = sock.sent.length;

  for (const type of ["QUESTION", "NEW_CONVERSATION", "TOOL_EXECUTE"] as const) {
    const env: Envelope = {
      version: 1,
      messageId: "m",
      type,
      conversationId: "c1",
      timestamp: "2026-10-22T00:00:00Z",
    };
    assert.throws(() => conn.sendEnvelope(env), /must not send kind/);
  }
  assert.equal(sock.sent.length, sentBefore, "nothing forbidden reached the socket");
  conn.stop();
});

test("inbound QUESTION is auto-ACKed with a fresh messageId and replyTo = delivered id", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  const { conn, inbound } = newConn(sockets, timers);
  conn.start();
  const sock = sockets[0]!;
  handshake(sock, new Uint8Array(16));

  const question: Envelope = {
    version: 1,
    messageId: "q-123",
    type: "QUESTION",
    conversationId: "conv-1",
    timestamp: "2026-10-22T00:00:00Z",
    payload: { question: "status?" },
  };
  sock.deliver(question);

  const ack = sock.parsedSent().find((m) => m["type"] === "ACK");
  assert.ok(ack, "an ACK was sent");
  assert.equal(ack!["replyTo"], "q-123");
  assert.equal(ack!["messageId"], "generated-id");
  assert.notEqual(ack!["messageId"], "q-123");
  assert.equal(inbound.length, 1);
  assert.equal(inbound[0]!.messageId, "q-123");
  conn.stop();
});

test("heartbeat fires on the injected interval as a HEARTBEAT frame", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  const { conn } = newConn(sockets, timers);
  conn.start();
  const sock = sockets[0]!;
  handshake(sock, new Uint8Array(16));

  timers.fire((t) => t.ms === 1000);
  const hb = sock.parsedSent().find((m) => m["type"] === "HEARTBEAT");
  assert.ok(hb, "a HEARTBEAT frame was sent on the interval");
  conn.stop();
});

test("reconnect backoff is bounded by maxDelay and driven by injected jitter", () => {
  const cfg = { baseDelayMs: 100, maxDelayMs: 500 };
  for (let attempt = 0; attempt < 8; attempt++) {
    const ceiling = Math.min(cfg.maxDelayMs, cfg.baseDelayMs * 2 ** attempt);
    assert.equal(nextBackoffDelayMs(attempt, cfg, () => 0.5), Math.floor(0.5 * ceiling));
    const d = nextBackoffDelayMs(attempt, cfg, () => 0.999);
    assert.ok(d >= 0 && d <= cfg.maxDelayMs, `delay ${d} within [0, ${cfg.maxDelayMs}]`);
  }
});

test("a dropped connection schedules a bounded reconnect that opens a new socket", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  const { conn } = newConn(sockets, timers);
  conn.start();
  const sock = sockets[0]!;
  handshake(sock, new Uint8Array(16));

  sock.fireClose();
  const reconnect = timers.pending.find((t) => t.ms <= 2000);
  assert.ok(reconnect, "a reconnect timer was scheduled");
  assert.ok(reconnect!.ms >= 0 && reconnect!.ms <= 2000, "reconnect delay is bounded");

  const before = sockets.length;
  timers.fire((t) => t === reconnect);
  assert.equal(sockets.length, before + 1, "a new socket was opened on reconnect");
  conn.stop();
});

test("onerror and onclose do not double-schedule a reconnect", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  const { conn } = newConn(sockets, timers);
  conn.start();
  const sock = sockets[0]!;
  handshake(sock, new Uint8Array(16));

  sock.fireError();
  sock.fireClose();
  const reconnects = timers.pending.filter((t) => t.ms <= 2000);
  assert.equal(reconnects.length, 1, "exactly one reconnect scheduled");
  conn.stop();
});

test("an oversized inbound frame is dropped before JSON.parse and the connection is torn down", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  const { conn, inbound, invalid } = newConn(sockets, timers, { maxInboundFrameBytes: 100 });
  conn.start();
  const sock = sockets[0]!;
  handshake(sock, new Uint8Array(16));

  // Use a valid envelope so rejection is attributable only to frame size.
  const oversized: Envelope = {
    version: 1,
    messageId: "m-oversized",
    type: "HEARTBEAT",
    timestamp: "2026-10-22T00:00:00Z",
    payload: { pad: "x".repeat(200) },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(oversized), "utf8") > 100, "fixture is actually oversized");

  sock.deliver(oversized);

  assert.equal(inbound.length, 0, "oversized frame never reaches onInbound");
  assert.equal(invalid.length, 0, "oversized frame is not reported as an invalid envelope (it never reaches validation)");
  assert.equal(sock.readyState, 3, "the socket is torn down");
  const reconnect = timers.pending.find((t) => t.ms <= 2000);
  assert.ok(reconnect, "a reconnect was scheduled, same as any other handshake/protocol violation");
  conn.stop();
});

test("a failed ACK send does not block delivering the envelope to onInbound", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  const { conn, inbound } = newConn(sockets, timers);
  conn.start();
  const sock = sockets[0]!;
  handshake(sock, new Uint8Array(16));

  // Keep state connected while forcing the ACK send to fail.
  sock.readyState = 3;
  const question: Envelope = {
    version: 1,
    messageId: "q-ack-fails",
    type: "QUESTION",
    conversationId: "conv-1",
    timestamp: "2026-10-22T00:00:00Z",
    payload: { question: "status?" },
  };

  assert.doesNotThrow(() => sock.deliver(question), "a failed ACK must not throw out of the message handler");
  assert.equal(inbound.length, 1, "the envelope is still delivered to onInbound despite the failed ACK");
  assert.equal(inbound[0]!.messageId, "q-ack-fails");
  conn.stop();
});

test("a throwing onInbound callback does not crash the connection or block later frames", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  let calls = 0;
  const { conn } = newConn(sockets, timers, {
    onInbound: () => {
      calls++;
      throw new Error("boom from caller callback");
    },
  });
  conn.start();
  const sock = sockets[0]!;
  handshake(sock, new Uint8Array(16));

  const makeQuestion = (messageId: string): Envelope => ({
    version: 1,
    messageId,
    type: "QUESTION",
    conversationId: "conv-1",
    timestamp: "2026-10-22T00:00:00Z",
    payload: { question: "status?" },
  });

  assert.doesNotThrow(() => sock.deliver(makeQuestion("q-1")), "a throwing onInbound must not crash the handler");
  assert.equal(conn.state, "connected", "the connection survives a throwing callback");
  assert.ok(sock.parsedSent().some((m) => m["type"] === "ACK" && m["replyTo"] === "q-1"));

  assert.doesNotThrow(() => sock.deliver(makeQuestion("q-2")), "a later frame is still processed normally");
  assert.equal(calls, 2, "onInbound was invoked for both frames despite throwing each time");
  assert.ok(sock.parsedSent().some((m) => m["type"] === "ACK" && m["replyTo"] === "q-2"));
  conn.stop();
});

test("a wake control frame calls onWake, is not an envelope, and and is not acked", () => {
  const sockets: FakeWebSocket[] = [];
  const timers = new FakeTimers();
  let woken = 0;
  const { conn, inbound, invalid } = newConn(sockets, timers, { onWake: () => void woken++ });
  conn.start();
  const sock = sockets[0]!;
  handshake(sock, new Uint8Array(16));
  const sentBefore = sock.sent.length;
  sock.deliver({ type: "wake", topic: "skills" });
  assert.equal(woken, 1);
  assert.equal(inbound.length, 0);
  assert.equal(invalid.length, 0);
  assert.equal(sock.sent.length, sentBefore, "a wake is never acknowledged");
  conn.stop();
});
