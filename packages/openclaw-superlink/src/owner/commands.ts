// Owner mutations use fresh guards and local identity only.

import { createHash } from "node:crypto";
import type { HubClient } from "../hub-client/client.js";
import type {
  DownloadAttachmentResult,
  ListMessagesResponse,
  ListPairingsResponse,
  ListPeersResponse,
  MintInviteResponse,
  PairingView,
  PeerView,
  StatusOkResponse,
} from "../hub-client/types.js";
import type { OwnerIdentity } from "./identity.js";
import type { LiveGuardSigner } from "./guard.js";
import { approvalMessage } from "../crypto/messages.js";

function contentResource(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

export interface OwnerCommandsDeps {
  client: HubClient;
  identity: OwnerIdentity;
  guard: LiveGuardSigner;
}

export interface ApproveParams {
  pairingId: string;
  expectedBFingerprint: string;
}

// Reject invalid RFC3339 values before signing.
function rfc3339ToUnixSeconds(ts: string): number {
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) throw new Error("pairing view carried an invalid RFC3339 timestamp");
  return Math.floor(ms / 1000);
}

export class OwnerCommands {
  readonly #client: HubClient;
  readonly #identity: OwnerIdentity;
  readonly #guard: LiveGuardSigner;

  constructor(deps: OwnerCommandsDeps) {
    this.#client = deps.client;
    this.#identity = deps.identity;
    this.#guard = deps.guard;
  }

  async invite(label: string): Promise<MintInviteResponse> {
    const lg = this.#guard.mint("peer.invite", contentResource(label));
    return this.#client.mintInvite({ label, liveGuard: lg.proof });
  }

  listPeers(): Promise<ListPeersResponse> {
    return this.#client.listPeers();
  }

  listPairings(): Promise<ListPairingsResponse> {
    return this.#client.listPairings();
  }

  getPairing(pairingId: string): Promise<PairingView> {
    return this.#client.getPairing(pairingId);
  }

  listMessages(conversationId: string): Promise<ListMessagesResponse> {
    return this.#client.listMessages(conversationId);
  }

  /** Download an attachment's bytes (no live-guard; owner scope only). */
  downloadAttachment(id: string): Promise<DownloadAttachmentResult> {
    return this.#client.downloadAttachment(id);
  }

  async approve(params: ApproveParams): Promise<StatusOkResponse> {
    const pv = await this.#client.getPairing(params.pairingId);

    if (pv.peerBFingerprint !== params.expectedBFingerprint) {
      throw new Error("approve: peer B fingerprint does not match the owner-confirmed value");
    }
    if (pv.ownerAFingerprint !== this.#identity.fingerprint) {
      throw new Error("approve: pairing owner-A fingerprint is not this owner identity");
    }

    const message = approvalMessage({
      pairingId: params.pairingId,
      inviteId: pv.inviteId,
      ownerAFingerprint: this.#identity.fingerprint,
      peerBFingerprint: params.expectedBFingerprint,
      verificationNonceHashHex: pv.verificationNonceHash,
      expiresAtUnix: rfc3339ToUnixSeconds(pv.expiresAt),
      side: "OWNER_A",
    });
    const signature = Buffer.from(this.#identity.sign(message)).toString("base64");
    const lg = this.#guard.mint("pairing.approve", params.pairingId);

    return this.#client.approveOwner(params.pairingId, {
      expectedBFingerprint: params.expectedBFingerprint,
      signature,
      liveGuard: lg.proof,
    });
  }

  reject(pairingId: string, reason: string): Promise<StatusOkResponse> {
    const lg = this.#guard.mint("pairing.reject", pairingId);
    return this.#client.reject(pairingId, { reason, liveGuard: lg.proof });
  }

  revoke(peerId: string, reason: string): Promise<StatusOkResponse> {
    const lg = this.#guard.mint("peer.revoke", peerId);
    return this.#client.revoke(peerId, { reason, liveGuard: lg.proof });
  }

  describePeer(peerId: string, description: string): Promise<PeerView> {
    const lg = this.#guard.mint("peer.describe", peerId);
    return this.#client.updatePeerDescription(peerId, { description, liveGuard: lg.proof });
  }
}
