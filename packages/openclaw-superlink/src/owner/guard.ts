// Each mutation gets a fresh, resource-bound owner intent proof.

import { randomBytes as nodeRandomBytes } from "node:crypto";
import { encodeGuardToken, guardMessage, type GuardAction, type GuardProof } from "../crypto/messages.js";

export const MIN_NONCE_BYTES = 16;

export interface GuardSigner {
  sign(message: Uint8Array): Uint8Array;
}

export interface LiveGuardSignerOptions {
  signer: GuardSigner;
  randomBytes?: (size: number) => Uint8Array;
  now?: () => number;
  nonceBytes?: number;
}

export interface LiveGuard {
  proof: GuardProof;
  token: string;
}

export class LiveGuardSigner {
  readonly #signer: GuardSigner;
  readonly #randomBytes: (size: number) => Uint8Array;
  readonly #now: () => number;
  readonly #nonceBytes: number;

  constructor(opts: LiveGuardSignerOptions) {
    const nonceBytes = opts.nonceBytes ?? MIN_NONCE_BYTES;
    if (!Number.isInteger(nonceBytes) || nonceBytes < MIN_NONCE_BYTES) {
      throw new Error(`live-guard nonce must be an integer >= ${MIN_NONCE_BYTES} bytes`);
    }
    this.#signer = opts.signer;
    this.#randomBytes = opts.randomBytes ?? ((n) => new Uint8Array(nodeRandomBytes(n)));
    this.#now = opts.now ?? Date.now;
    this.#nonceBytes = nonceBytes;
  }

  mint(action: GuardAction, resourceId: string): LiveGuard {
    const nonce = this.#randomBytes(this.#nonceBytes);
    if (nonce.length < MIN_NONCE_BYTES) {
      throw new Error(`live-guard nonce source returned fewer than ${MIN_NONCE_BYTES} bytes`);
    }
    const issuedAt = Math.floor(this.#now() / 1000);
    const signature = this.#signer.sign(guardMessage(action, resourceId, nonce, issuedAt));
    const proof: GuardProof = {
      nonce: Buffer.from(nonce).toString("base64url"),
      issuedAt,
      signature: Buffer.from(signature).toString("base64url"),
    };
    return { proof, token: encodeGuardToken(proof) };
  }
}
