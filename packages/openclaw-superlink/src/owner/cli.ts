#!/usr/bin/env node
// Owner CLI; only the one-time invite token may print secret material.

import { homedir } from "node:os";
import { join } from "node:path";
import { HubClient } from "../hub-client/client.js";
import { applyOwnerLink } from "../admin/link.js";
import { encodeInviteCode } from "../peer/invite-code.js";
import { LiveGuardSigner } from "./guard.js";
import { OwnerCommands } from "./commands.js";
import { OwnerConversations } from "./conversation.js";
import { isMainModule } from "../shared/main-module.js";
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
  hubBaseUrl: string;
}

function wire(): Wiring {
  // On the admin machine `setup` left a link to the local Hub, so no environment variables are needed there.
  const config = resolveOwnerConfig({ env: applyOwnerLink({ ...process.env }), defaultConfigDir: defaultConfigDir() });
  const identity = loadOrCreateOwnerIdentity(ownerKeyPath(config.configDir));
  const client = new HubClient({ baseUrl: config.hubBaseUrl, bearer: config.bearer });
  const guard = new LiveGuardSigner({ signer: identity });
  const commands = new OwnerCommands({ client, identity, guard });
  const conversations = new OwnerConversations({ client, guard });
  return { identity, commands, conversations, hubBaseUrl: config.hubBaseUrl };
}

function out(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function usage(): string {
  return [
    "superlink owner CLI",
    "  invite <label> [--hub-url https://hub.example.com]   (prints inviteCode for `superlink install`)",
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
      const { commands, hubBaseUrl } = wire();
      const flag = rest.indexOf("--hub-url");
      const hub = flag >= 0 ? requireArg(rest[flag + 1], "--hub-url") : hubBaseUrl;
      const positional = flag >= 0 ? rest.filter((_, i) => i !== flag && i !== flag + 1) : rest;
      const label = requireArg(positional[0], "label");
      const minted = await commands.invite(label);
      // The code a peer pastes into `superlink install`: the Hub address (as the peer will reach it) plus the one-time token.
      out({ ...minted, inviteCode: encodeInviteCode({ hub, token: minted.token }) });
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

if (isMainModule(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    process.exitCode = 1;
    process.stderr.write(`${err instanceof Error ? err.message : "error"}\n`);
  });
}
