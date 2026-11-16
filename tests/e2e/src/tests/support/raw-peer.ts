// Minimal peer-side primitives for tests that must stop partway through
// enrollment, or exercise inputs that the convenience helpers (SimulatedPeer,
// joinPairing) deliberately don't allow (e.g. a second redeemer racing the
// same token, or a reconnect attempt using a revoked identity).
import type { KeyObject } from "node:crypto";
import {
  generateEd25519,
  sign,
  hashToken,
  popMessage,
  PeerConnection,
  type Ed25519KeyPair,
  type HubClient,
  type RedeemResponse,
} from "@openclaw/superlink";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export interface RawRedeemResult {
  pair: Ed25519KeyPair;
  redeem: RedeemResponse;
}

/** Redeems an invite token directly against the Hub, stopping before
 * approve-local -- for tests that need to observe the mid-enrollment state
 * that `joinPairing()` never exposes. */
export async function redeemAsRawPeer(
  client: HubClient,
  token: string,
  pair: Ed25519KeyPair = generateEd25519(),
): Promise<RawRedeemResult> {
  const proof = sign(pair.privateKey, popMessage(hashToken(token), pair.publicKey));
  const redeem = await client.redeem({
    token,
    peerPublicKey: b64(pair.publicKey),
    proof: b64(proof),
  });
  return { pair, redeem };
}

/**
 * Starts a raw PeerConnection with a tight backoff and asserts it never
 * reaches "connected" within `waitMs`. Used to prove a revoked/rejected
 * peer's key is permanently refused at the challenge stage, without waiting
 * out SimulatedPeer's own 10s connect timeout.
 */
export async function assertNeverConnects(
  hubBaseUrl: string,
  peerId: string,
  privateKey: KeyObject,
  waitMs = 1500,
): Promise<void> {
  let connected = false;
  const conn = new PeerConnection({
    hubBaseUrl,
    peerId,
    privateKey,
    heartbeatIntervalMs: 30_000,
    backoff: { baseDelayMs: 50, maxDelayMs: 200 },
    onConnected: () => {
      connected = true;
    },
  });
  conn.start();
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  conn.stop();
  if (connected) {
    throw new Error("expected the peer connection to never reach 'connected', but it did");
  }
}
