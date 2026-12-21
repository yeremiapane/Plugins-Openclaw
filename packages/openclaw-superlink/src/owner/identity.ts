// Owner Ed25519 identity and injected secret configuration.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyObject } from "node:crypto";
import {
  ed25519FromSeed,
  exportRawPublicKey,
  generateEd25519,
  loadPrivateKey,
  savePrivateKey,
  sign as edSign,
  type Ed25519KeyPair,
} from "../crypto/keys.js";
import { fingerprint } from "../crypto/messages.js";

export const ENV_HUB_URL = "SUPERLINK_HUB_URL";
export const ENV_OWNER_BEARER = "SUPERLINK_OWNER_BEARER";
export const ENV_OWNER_BEARER_FILE = "SUPERLINK_OWNER_BEARER_FILE";
export const ENV_CONFIG_DIR = "SUPERLINK_CONFIG_DIR";

const OWNER_KEY_FILE = "owner.key";

export function ownerKeyPath(configDir: string): string {
  return join(configDir, OWNER_KEY_FILE);
}

export interface OwnerConfig {
  configDir: string;
  hubBaseUrl: string;
  bearer: string;
}

export interface ResolveConfigParams {
  configDir?: string;
  hubBaseUrl?: string;
  bearer?: string;
  env?: Record<string, string | undefined>;
  defaultConfigDir?: string;
}

/** The bearer from a 0600 file (`SUPERLINK_OWNER_BEARER_FILE`), so the token never has to sit in an environment. */
function readBearerFile(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    // Never echo the path or the cause: the caller reports a missing bearer.
    return undefined;
  }
}

export function resolveOwnerConfig(params: ResolveConfigParams = {}): OwnerConfig {
  const env = params.env ?? process.env;
  const hubBaseUrl = params.hubBaseUrl ?? env[ENV_HUB_URL];
  const bearer = params.bearer ?? (env[ENV_OWNER_BEARER] || undefined) ?? readBearerFile(env[ENV_OWNER_BEARER_FILE]);
  const configDir = params.configDir ?? (env[ENV_CONFIG_DIR] || undefined) ?? params.defaultConfigDir;
  if (!hubBaseUrl) throw new Error(`owner config: hub base URL is required (set ${ENV_HUB_URL})`);
  if (!ownerHubUrlAllowed(hubBaseUrl, env)) {
    throw new Error(`owner config: hub URL must be https://, or http:// to loopback (set SUPERLINK_ALLOW_INSECURE_HUB=1 for other http hosts)`);
  }
  if (!bearer) throw new Error(`owner config: owner bearer is required (set ${ENV_OWNER_BEARER})`);
  if (!configDir) throw new Error(`owner config: config dir is required (set ${ENV_CONFIG_DIR})`);
  return { configDir, hubBaseUrl, bearer };
}

/** https for any host. Plain http only for loopback, or when the insecure opt-in is set. */
function ownerHubUrlAllowed(raw: string, env: Record<string, string | undefined>): boolean {
  const allow = env.SUPERLINK_ALLOW_INSECURE_HUB;
  if (allow === "1" || allow === "true") return true;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export interface OwnerIdentity {
  readonly publicKey: Uint8Array;
  readonly fingerprint: string;
  sign(message: Uint8Array): Uint8Array;
  publicKeyBase64Url(): string;
}

class Ed25519OwnerIdentity implements OwnerIdentity {
  readonly publicKey: Uint8Array;
  readonly fingerprint: string;
  readonly #privateKey: KeyObject;

  constructor(keyPair: Ed25519KeyPair) {
    this.publicKey = keyPair.publicKey;
    this.fingerprint = fingerprint(keyPair.publicKey);
    this.#privateKey = keyPair.privateKey;
  }

  sign(message: Uint8Array): Uint8Array {
    return edSign(this.#privateKey, message);
  }

  publicKeyBase64Url(): string {
    return Buffer.from(this.publicKey).toString("base64url");
  }
}

export function ownerIdentityFromKeyPair(keyPair: Ed25519KeyPair): OwnerIdentity {
  return new Ed25519OwnerIdentity(keyPair);
}

export function ownerIdentityFromSeed(seed: Uint8Array): OwnerIdentity {
  return new Ed25519OwnerIdentity(ed25519FromSeed(seed));
}

export function loadOwnerIdentity(keyPath: string): OwnerIdentity {
  const privateKey = loadPrivateKey(keyPath);
  return new Ed25519OwnerIdentity({ publicKey: exportRawPublicKey(privateKey), privateKey });
}

export function createOwnerIdentity(keyPath: string): OwnerIdentity {
  const keyPair = generateEd25519();
  savePrivateKey(keyPath, keyPair.privateKey);
  return new Ed25519OwnerIdentity(keyPair);
}

export function loadOrCreateOwnerIdentity(keyPath: string): OwnerIdentity {
  return existsSync(keyPath) ? loadOwnerIdentity(keyPath) : createOwnerIdentity(keyPath);
}
