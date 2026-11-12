#!/usr/bin/env node
// Owner CLI; only the one-time invite token may print secret material.

import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HubClient } from "../hub-client/client.js";
import { LiveGuardSigner } from "./guard.js";
import { OwnerCommands } from "./commands.js";
import { OwnerConversations } from "./conversation.js";
import {
  loadOrCreateOwnerIdentity,
  ownerKeyPath,
  resolveOwnerConfig,
  type OwnerIdentity,
} from "./identity.js";

function defaultConfigDir(): string {
  return join(homedir(), ".superlink");
}

interface Wiring {
  identity: OwnerIdentity;
  commands: OwnerCommands;
  conversations: OwnerConversations;
}

function wire(): Wiring {
  const config = resolveOwnerConfig({ defaultConfigDir: defaultConfigDir() });
  const identity = loadOrCreateOwnerIdentity(ownerKeyPath(config.configDir));
  const client = new HubClient({ baseUrl: config.hubBaseUrl, bearer: config.bearer });
  const guard = new LiveGuardSigner({ signer: identity });
  const commands = new OwnerCommands({ client, identity, guard });
  const conversations = new OwnerConversations({ client, guard });
  return { identity, commands, conversations };
}

function out(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function usage(): string {
  return [
    "superlink owner CLI",
    "  invite <label>",
    "  peers",
    "  pairings [pairingId]",
    "  approve <pairingId> <expectedBFingerprint>",
    "  reject <pairingId> <reason...>",
    "  revoke <peerId> <reason...>",
    "  describe <peerId> [description...]  (omit description to clear it)",
    "  ask <peerId> <question...>",
    "  answer <clarificationMessageId> <conversationId> <requestId> <answer...>",
    "  whoami",
  ].join("\n");
}

function requireArg(value: string | undefined, name: string): string {
  if (value === undefined || value.length === 0) throw new Error(`missing argument: ${name}`);
  return value;
}

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "invite": {
      const { commands } = wire();
      out(await commands.invite(requireArg(rest[0], "label")));
      return;
    }
    case "peers": {
      const { commands } = wire();
      out(await commands.listPeers());
      return;
    }
    case "pairings": {
      const { commands } = wire();
      out(rest[0] ? await commands.getPairing(rest[0]) : await commands.listPairings());
      return;
    }
    case "approve": {
      const { commands } = wire();
      out(
        await commands.approve({
          pairingId: requireArg(rest[0], "pairingId"),
          expectedBFingerprint: requireArg(rest[1], "expectedBFingerprint"),
        }),
      );
      return;
    }
    case "reject": {
      const { commands } = wire();
      const pairingId = requireArg(rest[0], "pairingId");
      out(await commands.reject(pairingId, requireArg(rest.slice(1).join(" "), "reason")));
      return;
    }
    case "revoke": {
      const { commands } = wire();
      const peerId = requireArg(rest[0], "peerId");
      out(await commands.revoke(peerId, requireArg(rest.slice(1).join(" "), "reason")));
      return;
    }
    case "describe": {
      const { commands } = wire();
      const peerId = requireArg(rest[0], "peerId");
      out(await commands.describePeer(peerId, rest.slice(1).join(" ")));
      return;
    }
    case "ask": {
      const { conversations } = wire();
      const peerId = requireArg(rest[0], "peerId");
      out(await conversations.initiate({ peerId, question: requireArg(rest.slice(1).join(" "), "question") }));
      return;
    }
    case "answer": {
      const { conversations } = wire();
      out(
        await conversations.answerClarification({
          clarificationMessageId: requireArg(rest[0], "clarificationMessageId"),
          conversationId: requireArg(rest[1], "conversationId"),
          requestId: requireArg(rest[2], "requestId"),
          answer: requireArg(rest.slice(3).join(" "), "answer"),
        }),
      );
      return;
    }
    case "whoami": {
      const { identity } = wire();
      out({ fingerprint: identity.fingerprint, publicKey: identity.publicKeyBase64Url() });
      return;
    }
    default:
      process.stdout.write(`${usage()}\n`);
      if (cmd !== undefined && cmd !== "help" && cmd !== "--help") process.exitCode = 2;
      return;
  }
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    process.exitCode = 1;
    process.stderr.write(`${err instanceof Error ? err.message : "error"}\n`);
  });
}
