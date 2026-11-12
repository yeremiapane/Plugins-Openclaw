// Owner attachment downloads are explicit opt-in.
export const ENV_OWNER_WORKSPACE_ROOT = "OPENCLAW_SUPERLINK_OWNER_WORKSPACE_ROOT";

export interface OwnerRunConfigOptions {
  ownerWorkspaceRoot?: string;
  env?: Record<string, string | undefined>;
}

export function resolveOwnerWorkspaceRoot(opts: OwnerRunConfigOptions = {}): string | undefined {
  const env = opts.env ?? process.env;
  return opts.ownerWorkspaceRoot ?? env[ENV_OWNER_WORKSPACE_ROOT];
}
