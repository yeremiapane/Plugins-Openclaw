// Ed25519 helpers using the Hub's raw 32-byte public-key format.

import { execFileSync } from "node:child_process";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as nodeSign,
  verify as nodeVerify,
  type KeyObject,
} from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";

export const PUBLIC_KEY_SIZE = 32;
export const SIGNATURE_SIZE = 64;

const PKCS8_ED25519_SEED_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface Ed25519KeyPair {
  publicKey: Uint8Array;
  privateKey: KeyObject;
}

export function generateEd25519(): Ed25519KeyPair {
  const { privateKey } = generateKeyPairSync("ed25519");
  return { publicKey: exportRawPublicKey(privateKey), privateKey };
}

export function ed25519FromSeed(seed: Uint8Array): Ed25519KeyPair {
  if (seed.length !== 32) throw new Error("ed25519 seed must be 32 bytes");
  const der = Buffer.concat([PKCS8_ED25519_SEED_PREFIX, Buffer.from(seed)]);
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  return { publicKey: exportRawPublicKey(privateKey), privateKey };
}

export function exportRawPublicKey(key: KeyObject): Uint8Array {
  const pub = key.type === "private" ? createPublicKey(key) : key;
  const jwk = pub.export({ format: "jwk" });
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
    throw new Error("not an Ed25519 public key");
  }
  return new Uint8Array(Buffer.from(jwk.x, "base64url"));
}

export function importRawPublicKey(raw: Uint8Array): KeyObject {
  if (raw.length !== PUBLIC_KEY_SIZE) throw new Error("public key must be 32 bytes");
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(raw).toString("base64url") },
    format: "jwk",
  });
}

export function sign(privateKey: KeyObject, message: Uint8Array): Uint8Array {
  return new Uint8Array(nodeSign(null, message, privateKey));
}

export function verify(
  publicKey: Uint8Array | KeyObject,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  try {
    if (signature.length !== SIGNATURE_SIZE) return false;
    const key =
      publicKey instanceof Uint8Array ? importRawPublicKey(publicKey) : publicKey;
    return nodeVerify(null, message, key, signature);
  } catch {
    return false;
  }
}

// NTFS ignores POSIX modes, so restrict ACLs with best-effort icacls.
function hardenWindowsAcl(path: string, rights: "F" | "RW", container = false): void {
  if (process.platform !== "win32") return;
  try {
    const user = userInfo().username;
    execFileSync("icacls", [path, "/inheritance:r", "/grant:r", `${user}:${container ? "(OI)(CI)" : ""}(${rights})`], {
      stdio: "ignore",
    });
  } catch {
  }
}

export function savePrivateKey(path: string, privateKey: KeyObject): void {
  const der = privateKey.export({ type: "pkcs8", format: "der" });
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  hardenWindowsAcl(dir, "F", true); // inheritable, or files created later in the dir would have no access
  writeFileSync(path, der, { mode: 0o600 });
  hardenWindowsAcl(path, "RW");
}

export function loadPrivateKey(path: string): KeyObject {
  const der = readFileSync(path);
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}
