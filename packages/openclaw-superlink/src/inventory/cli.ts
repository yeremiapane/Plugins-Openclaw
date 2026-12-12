#!/usr/bin/env node
import { HubClient } from "../hub-client/client.js";
import { collectHostInventory, hostSkillTargets, reportHostInventory } from "./host.js";
import { startSkillPoller, watchSkillWake, writeOverride } from "./executor.js";

/**
 * `superlink-inventory`: publish the Claude Code and Codex agents/skills on
 * this machine to the Hub, read-only. Config comes from the environment so no
 * secret is ever put on a command line:
 *   SUPERLINK_HUB_URL, SUPERLINK_OWNER_BEARER
 * `--watch` repeats every 10 minutes; without it the command runs once.
 */
async function main(): Promise<number> {
  const url = process.env["SUPERLINK_HUB_URL"];
  const bearer = process.env["SUPERLINK_OWNER_BEARER"];
  if (!url || !bearer) {
    process.stderr.write("set SUPERLINK_HUB_URL and SUPERLINK_OWNER_BEARER\n");
    return 2;
  }
  const hub = new HubClient({ baseUrl: url, bearer });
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
  const over = writeOverride(process.env);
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
