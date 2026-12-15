// Explicit options override environment and defaults; bearer remains env-only.

import type { BackoffConfig } from "./wss-client.js";

export const ENV_A2A_BEARER = "SUPERLINK_A2A_BEARER";
export const ENV_A2A_TIMEOUT_MS = "SUPERLINK_A2A_TIMEOUT_MS";
export const ENV_HEARTBEAT_MS = "SUPERLINK_HEARTBEAT_MS";
export const ENV_BACKOFF_BASE_MS = "SUPERLINK_BACKOFF_BASE_MS";
export const ENV_BACKOFF_MAX_MS = "SUPERLINK_BACKOFF_MAX_MS";
export const ENV_WORKSPACE_ROOT = "SUPERLINK_WORKSPACE_ROOT";
export const ENV_ATTACH_EXTRA_ROOTS = "SUPERLINK_ATTACH_EXTRA_ROOTS";

const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_BACKOFF_MAX_MS = 30_000;

export interface RunConfigOptions {
  a2aBearer?: string;
  a2aTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  env?: Record<string, string | undefined>;
  workspaceRoot?: string;
  attachExtraRoots?: string[];
}

function parsePositiveInt(v: string | number | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

export function resolveA2aBearer(opts: RunConfigOptions = {}): string | undefined {
  const env = opts.env ?? process.env;
  return opts.a2aBearer ?? env[ENV_A2A_BEARER];
}

// Undefined leaves A2aNativeAdapter on its own built-in default.
export function resolveA2aTimeoutMs(opts: RunConfigOptions = {}): number | undefined {
  const env = opts.env ?? process.env;
  return parsePositiveInt(opts.a2aTimeoutMs) ?? parsePositiveInt(env[ENV_A2A_TIMEOUT_MS]);
}

export function resolveWorkspaceRoot(opts: RunConfigOptions = {}): string | undefined {
  const env = opts.env ?? process.env;
  return opts.workspaceRoot ?? env[ENV_WORKSPACE_ROOT];
}

export function resolveAttachExtraRoots(opts: RunConfigOptions = {}): string[] {
  if (opts.attachExtraRoots !== undefined) return opts.attachExtraRoots;
  const env = opts.env ?? process.env;
  const raw = env[ENV_ATTACH_EXTRA_ROOTS];
  if (raw === undefined || raw.length === 0) return [];
  return raw
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export function resolveHeartbeatIntervalMs(opts: RunConfigOptions = {}): number {
  const env = opts.env ?? process.env;
  return (
    parsePositiveInt(opts.heartbeatIntervalMs) ??
    parsePositiveInt(env[ENV_HEARTBEAT_MS]) ??
    DEFAULT_HEARTBEAT_MS
  );
}

export function resolveBackoffConfig(opts: RunConfigOptions = {}): BackoffConfig {
  const env = opts.env ?? process.env;
  const baseDelayMs =
    parsePositiveInt(opts.backoffBaseMs) ??
    parsePositiveInt(env[ENV_BACKOFF_BASE_MS]) ??
    DEFAULT_BACKOFF_BASE_MS;
  const maxDelayMs =
    parsePositiveInt(opts.backoffMaxMs) ??
    parsePositiveInt(env[ENV_BACKOFF_MAX_MS]) ??
    DEFAULT_BACKOFF_MAX_MS;
  return { baseDelayMs, maxDelayMs };
}
