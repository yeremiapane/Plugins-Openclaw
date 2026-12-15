/**
 * Environment names for this machine's peer settings: `SUPERLINK_*`. The old `OPENCLAW_SUPERLINK_*` names
 * are still read, so an existing install keeps working until its env file is updated.
 *
 * Two names differ from a plain prefix swap, because the owner side already uses them for something else:
 * the peer's config dir and Hub URL are SUPERLINK_PEER_CONFIG_DIR and SUPERLINK_PEER_HUB_URL.
 */
export const LEGACY_PREFIX = "OPENCLAW_SUPERLINK_";

/** Every peer setting that may be pinned into the autostart service file. Owner secrets (SUPERLINK_OWNER_BEARER...) are not here. */
export const PEER_ENV_KEYS: readonly string[] = [
  "SUPERLINK_PEER_CONFIG_DIR", "SUPERLINK_PEER_HUB_URL", "SUPERLINK_ALLOW_INSECURE_HUB",
  "SUPERLINK_A2A_BEARER", "SUPERLINK_A2A_URL", "SUPERLINK_A2A_TIMEOUT_MS",
  "SUPERLINK_HEARTBEAT_MS", "SUPERLINK_BACKOFF_BASE_MS", "SUPERLINK_BACKOFF_MAX_MS",
  "SUPERLINK_WORKSPACE_ROOT", "SUPERLINK_OWNER_WORKSPACE_ROOT", "SUPERLINK_ATTACH_EXTRA_ROOTS",
  "SUPERLINK_RUNTIME", "SUPERLINK_SKILLS_DIR", "SUPERLINK_CONFIG_FILE", "SUPERLINK_HOST_INVENTORY",
  "SUPERLINK_AGENT_ADMIN", "SUPERLINK_SKILL_WRITE", "SUPERLINK_AGENTS_MD_PATH", "SUPERLINK_SKIP_AGENTS_MD",
  "SUPERLINK_SUPERVISED", "SUPERLINK_NO_AUTORUN", "SUPERLINK_AUTOSTART", "SUPERLINK_SERVICE",
];

/** OPENCLAW_SUPERLINK_X -> SUPERLINK_X (CONFIG_DIR and HUB_URL -> SUPERLINK_PEER_*). Undefined if not a legacy name. */
export function modernName(legacy: string): string | undefined {
  if (!legacy.startsWith(LEGACY_PREFIX)) return undefined;
  const rest = legacy.slice(LEGACY_PREFIX.length);
  if (!/^[A-Z0-9_]+$/.test(rest)) return undefined;
  return rest === "CONFIG_DIR" || rest === "HUB_URL" ? `SUPERLINK_PEER_${rest}` : `SUPERLINK_${rest}`;
}

/** Copy each legacy variable to its new name when the new one is not set. Returns env. */
export function adoptLegacyEnv<T extends Record<string, string | undefined>>(env: T): T {
  for (const [k, v] of Object.entries(env)) {
    const n = modernName(k);
    if (n !== undefined && v !== undefined && v !== "" && (env[n] === undefined || env[n] === "")) (env as Record<string, string | undefined>)[n] = v;
  }
  return env;
}
