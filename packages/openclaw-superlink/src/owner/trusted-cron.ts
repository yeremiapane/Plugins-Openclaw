// Narrow owner-equivalence for pre-approved recurring cron jobs.
//
// `ctx.senderIsOwner` is false for every cron-triggered run: OpenClaw's own
// Gateway computes `senderIsOwner = params.restoredCronContinuation ? true :
// clientHasAdminScope(params.client)`, and a freshly-dispatched cron run is
// never a "restored" continuation and never carries admin client scope. That
// is a structural gap in the host, not a bug in this plugin (see memory
// superlink-cron-ownergate-conflict.md). This module closes it for specific,
// owner-configured jobs only.
//
// Trust source: an env var only the party who controls the container/host
// config can set — the same trust boundary SUPERLINK_OWNER_BEARER already
// relies on (whoever can edit the plugin's env can already mint owner Hub
// credentials). Nothing here is influenced by chat content, a peer, or the
// model itself.
//
// Trust match: the live `ctx.sessionKey` the host computes for a tool
// invocation, matched against the pattern empirically confirmed for cron
// executions: "agent:<agentId>:cron:<jobId>:run:<runId>". Only an exact job
// id listed by the owner is trusted — never a prefix/regex supplied by config.

const CRON_SESSION_KEY_PATTERN = /^agent:[^:]+:cron:([^:]+):run:[^:]+$/;

export function extractCronJobId(sessionKey: string | undefined): string | undefined {
  if (typeof sessionKey !== "string") return undefined;
  const match = CRON_SESSION_KEY_PATTERN.exec(sessionKey);
  return match?.[1];
}

const AGENT_SESSION_KEY_PATTERN = /^agent:([^:]+):/;

/** The calling agent, lower-cased to match the Hub's agent id format. */
export function extractAgentId(sessionKey: string | undefined): string | undefined {
  if (typeof sessionKey !== "string") return undefined;
  const match = AGENT_SESSION_KEY_PATTERN.exec(sessionKey);
  return match?.[1]?.toLowerCase();
}

export function isTrustedCronSessionKey(
  sessionKey: string | undefined,
  trustedJobIds: ReadonlySet<string>,
): boolean {
  if (trustedJobIds.size === 0) return false;
  const jobId = extractCronJobId(sessionKey);
  return jobId !== undefined && trustedJobIds.has(jobId);
}

const ENV_TRUSTED_CRON_JOB_IDS = "SUPERLINK_TRUSTED_CRON_JOB_IDS";

export function resolveTrustedCronJobIds(
  env: Record<string, string | undefined> = process.env,
): ReadonlySet<string> {
  const raw = env[ENV_TRUSTED_CRON_JOB_IDS];
  if (raw === undefined || raw.trim() === "") return new Set();
  return new Set(
    raw
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
}
