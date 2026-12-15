#!/usr/bin/env node
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { GuardAction } from "../crypto/messages.js";
import { HubClient } from "../hub-client/client.js";
import { LiveGuardSigner } from "../owner/guard.js";
import { loadOwnerIdentity, ownerKeyPath } from "../owner/identity.js";
import { collectHostInventory, hostSkillTargets, reportHostInventory } from "./host.js";
import { startSkillPoller, watchSkillWake, writeOverride } from "./executor.js";
import { adoptLegacyEnv } from "../shared/env-compat.js";

/**
 * `superlink-inventory`: publish the Claude Code and Codex agents/skills on
 * this machine to the Hub. Config comes from the environment so no secret is
 * ever put on a command line:
 *   SUPERLINK_HUB_URL, SUPERLINK_OWNER_BEARER
 * `--watch` repeats every 10 minutes and applies queued skill commands. That
 * needs the existing owner key at SUPERLINK_CONFIG_DIR/owner.key, or
 * ~/.openclaw/superlink-owner/owner.key.
 */
function skillWatchClient(url: string, bearer: string): HubClient | undefined {
  const configDir = process.env["SUPERLINK_CONFIG_DIR"] || join(homedir(), ".openclaw", "superlink-owner");
  const keyPath = ownerKeyPath(configDir);
  if (!existsSync(keyPath)) {
    process.stderr.write(`owner key is required to apply skill commands: ${keyPath}\n`);
    return undefined;
  }
  const identity = loadOwnerIdentity(keyPath);
  const guard = new LiveGuardSigner({ signer: identity });
  return new HubClient({
    baseUrl: url,
    bearer,
    guard: (action, resource) => guard.mint(action as GuardAction, resource).token,
  });
}

async function main(): Promise<number> {
  const url = process.env["SUPERLINK_HUB_URL"];
  const bearer = process.env["SUPERLINK_OWNER_BEARER"];
  if (!url || !bearer) {
    process.stderr.write("set SUPERLINK_HUB_URL and SUPERLINK_OWNER_BEARER\n");
    return 2;
  }
  const watching = process.argv.includes("--watch");
  const hub = watching ? skillWatchClient(url, bearer) : new HubClient({ baseUrl: url, bearer });
  if (!hub) return 2;
  const once = async (): Promise<void> => {
    const inv = await collectHostInventory();
    await reportHostInventory(hub, inv);
    process.stdout.write(
      `reported claude=${inv.claude.length} agents (${inv.claude[0]?.skills?.length ?? 0} skills), codex skills=${inv.codex[0]?.skills?.length ?? 0}\n`,
    );
  };
  try {
    await once();
  } catch (err) {
    process.stderr.write(`inventory failed: ${err instanceof Error ? err.message : "unknown error"}\n`);
    if (!process.argv.includes("--watch")) return 1;
  }
  if (!process.argv.includes("--watch")) return 0;
  setInterval(() => void once().catch((e) => process.stderr.write(`inventory failed: ${e instanceof Error ? e.message : "error"}\n`)), 10 * 60_000);
  // Changes follow the Hub's admin setting unless this machine overrides it.
  const over = writeOverride(adoptLegacyEnv(process.env));
  const poller = startSkillPoller(
    { claim: (r) => hub.claimSkillCommands(r), finish: (id, ok, m, content) => hub.finishSkillCommand(id, ok, m, content) },
    () => hostSkillTargets().map((t) => ({ ...t, ...over, afterWrite: once })),
    (l) => process.stdout.write(`${l}\n`),
  );
  watchSkillWake((signal) => hub.openSkillWake(signal), poller.poke, (l) => process.stdout.write(`${l}\n`));
  process.stdout.write(`skill management for claude, codex: ${over.readOnly === true ? "read-only (local override)" : over.readOnly === false ? "read + write (local override)" : "read + write when the Hub allows it"}\n`);
  return -1; // keep running
}

void main().then((code) => {
  if (code >= 0) process.exit(code);
});
