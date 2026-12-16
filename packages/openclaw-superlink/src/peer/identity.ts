// Restrictive peer identity persistence with secret-free errors.

import { chmodSync, existsSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { KeyObject } from "node:crypto";
import {
  exportRawPublicKey,
  loadPrivateKey,
  savePrivateKey,
  type Ed25519KeyPair,
} from "../crypto/keys.js";
import type { PairingState } from "../hub-client/types.js";

export const ENV_CONFIG_DIR = "SUPERLINK_PEER_CONFIG_DIR";
export const ENV_HUB_URL = "SUPERLINK_PEER_HUB_URL";

export interface PeerPairingMetadata {
  hubBaseUrl: string;
  peerId: string;
  pairingId: string;
  ownerAFingerprint: string;
  state?: PairingState;
}

export interface ConfigLocationOptions {
  configDir?: string;
  hubBaseUrl?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
}

export function resolveConfigDir(opts: ConfigLocationOptions = {}): string {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? homedir();
  return opts.configDir ?? (env[ENV_CONFIG_DIR] || undefined) ?? join(home, ".openclaw", "superlink");
}

export function resolveHubBaseUrl(opts: ConfigLocationOptions = {}): string | undefined {
  const env = opts.env ?? process.env;
  return opts.hubBaseUrl ?? env[ENV_HUB_URL];
}

export function isValidHubBaseUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048 || value.trim() !== value) return false;
  if (!value.startsWith("https://") && !value.startsWith("http://")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value) || value.includes("?") || value.includes("#")) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.hostname !== "" &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

export const ENV_ALLOW_INSECURE_HUB = "SUPERLINK_ALLOW_INSECURE_HUB";

export function isSecureHubUrl(url: string, opts: ConfigLocationOptions = {}): boolean {
  if (url.startsWith("https://")) return true;
  const env = opts.env ?? process.env;
  const allow = env[ENV_ALLOW_INSECURE_HUB];
  return allow === "1" || allow === "true";
}

export function isPinnedHubUrl(url: string, opts: ConfigLocationOptions = {}): boolean {
  const expected = resolveHubBaseUrl(opts);
  if (expected === undefined || expected === "") return false;
  return url === expected;
}

export class PeerIdentityStore {
  readonly configDir: string;
  readonly keyPath: string;
  readonly metadataPath: string;
  readonly hubPinPath: string;

  constructor(configDir: string) {
    this.configDir = configDir;
    this.keyPath = join(configDir, "peer.key");
    this.metadataPath = join(configDir, "peer.json");
    this.hubPinPath = join(configDir, "hub.pin");
  }

  hasKey(): boolean {
    return existsSync(this.keyPath);
  }

  loadKeyPair(): Ed25519KeyPair | null {
    if (!this.hasKey()) return null;
    const privateKey = loadPrivateKey(this.keyPath);
    return { publicKey: exportRawPublicKey(privateKey), privateKey };
  }

  saveKeyPair(pair: Ed25519KeyPair): void {
    savePrivateKey(this.keyPath, pair.privateKey);
  }

  saveKey(privateKey: KeyObject): void {
    savePrivateKey(this.keyPath, privateKey);
  }

  loadMetadata(): PeerPairingMetadata | null {
    if (!existsSync(this.metadataPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.metadataPath, "utf8")) as unknown;
      if (!isMetadata(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  saveMetadata(meta: PeerPairingMetadata): void {
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.metadataPath, JSON.stringify(meta, null, 2), { mode: 0o600 });
  }

  loadHubPin(): string | undefined {
    if (!existsSync(this.hubPinPath)) return undefined;
    try {
      const value = readFileSync(this.hubPinPath, "utf8");
      return isValidHubBaseUrl(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  saveHubPin(url: string): void {
    if (!isValidHubBaseUrl(url)) throw new Error("invalid Hub URL pin");
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.hubPinPath, url, { mode: 0o600 });
    chmodSync(this.hubPinPath, 0o600);
  }

  clear(): void {
    rmSync(this.keyPath, { force: true });
    rmSync(this.metadataPath, { force: true });
    rmSync(this.hubPinPath, { force: true });
  }
}

/** An explicit environment pin takes precedence; otherwise use the local pairing pin. */
export function hubUrlPinned(
  store: Pick<PeerIdentityStore, "loadHubPin">,
  url: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const envPin = env[ENV_HUB_URL];
  const expected = envPin !== undefined && envPin !== "" ? envPin : store.loadHubPin();
  return expected !== undefined && expected !== "" && url === expected;
}

function isMetadata(v: unknown): v is PeerPairingMetadata {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o["hubBaseUrl"] === "string" &&
    typeof o["peerId"] === "string" &&
    typeof o["pairingId"] === "string" &&
    typeof o["ownerAFingerprint"] === "string"
  );
}
