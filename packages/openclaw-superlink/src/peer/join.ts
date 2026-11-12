// Persist identity only after out-of-band pairing verification.

import { generateEd25519, sign, type Ed25519KeyPair } from "../crypto/keys.js";
import { approvalMessage, fingerprint, hashToken, popMessage } from "../crypto/messages.js";
import type { HubClient } from "../hub-client/client.js";
import type { PairingState } from "../hub-client/types.js";
import { PeerIdentityStore } from "./identity.js";

export interface PairingVerification {
  pairingId: string;
  peerId: string;
  ownerAFingerprint: string;
  peerBFingerprint: string;
  sas: string;
}

export type ConfirmFn = (v: PairingVerification) => boolean | Promise<boolean>;
export type DisplayFn = (v: PairingVerification) => void;

export interface JoinDeps {
  hub: HubClient;
  store: PeerIdentityStore;
  confirm: ConfirmFn;
  display?: DisplayFn;
  keyPairFactory?: () => Ed25519KeyPair;
}

export interface JoinParams {
  token: string;
  hubBaseUrl: string;
}

export interface JoinResult {
  approved: boolean;
  pairingId: string;
  peerId: string;
  ownerAFingerprint: string;
  state: PairingState;
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export async function joinPairing(params: JoinParams, deps: JoinDeps): Promise<JoinResult> {
  const { hub, store, confirm } = deps;

  const pair = store.loadKeyPair() ?? (deps.keyPairFactory ?? generateEd25519)();

  const proof = sign(pair.privateKey, popMessage(hashToken(params.token), pair.publicKey));

  const r = await hub.redeem({
    token: params.token,
    peerPublicKey: b64(pair.publicKey),
    proof: b64(proof),
  });

  const localPeerBFingerprint = fingerprint(pair.publicKey);
  if (localPeerBFingerprint !== r.peerBFingerprint) {
    throw new Error("peer fingerprint mismatch: Hub bound a different key");
  }

  const verification: PairingVerification = {
    pairingId: r.pairingId,
    peerId: r.peerId,
    ownerAFingerprint: r.ownerAFingerprint,
    peerBFingerprint: localPeerBFingerprint,
    sas: r.sas,
  };

  deps.display?.(verification);

  const confirmed = await confirm(verification);
  if (!confirmed) {
    return {
      approved: false,
      pairingId: r.pairingId,
      peerId: r.peerId,
      ownerAFingerprint: r.ownerAFingerprint,
      state: r.state,
    };
  }

  const expiresMs = Date.parse(r.pairingExpiresAt);
  if (!Number.isFinite(expiresMs)) {
    throw new Error("invalid pairingExpiresAt in redeem response");
  }
  const expiresAtUnix = Math.floor(expiresMs / 1000);

  const approvalSig = sign(
    pair.privateKey,
    approvalMessage({
      pairingId: r.pairingId,
      inviteId: r.inviteId,
      ownerAFingerprint: r.ownerAFingerprint,
      peerBFingerprint: localPeerBFingerprint,
      verificationNonceHashHex: r.verificationNonceHash,
      expiresAtUnix,
      side: "OWNER_B",
    }),
  );

  await hub.approveLocal(r.pairingId, {
    expectedAFingerprint: r.ownerAFingerprint,
    signature: b64(approvalSig),
  });

  store.saveKeyPair(pair);
  store.saveMetadata({
    hubBaseUrl: params.hubBaseUrl,
    peerId: r.peerId,
    pairingId: r.pairingId,
    ownerAFingerprint: r.ownerAFingerprint,
    state: r.state,
  });

  return {
    approved: true,
    pairingId: r.pairingId,
    peerId: r.peerId,
    ownerAFingerprint: r.ownerAFingerprint,
    state: r.state,
  };
}
