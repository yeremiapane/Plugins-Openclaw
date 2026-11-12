// Owner-only peer description mutation with invocation freshness checks.

import type { OwnerIdentityProvider, ToolDefinition } from "../sdk/adapter.js";
import type { OpenClawHost } from "../sdk/adapter.js";
import type { OwnerCommands } from "./commands.js";
import type { PeerView } from "../hub-client/types.js";

export const DESCRIBE_TOOL_NAME = "superlink_describe";

export interface DescribeToolDeps {
  commands: OwnerCommands;
}

export interface DescribeToolInput {
  peerId: string;
  description: string;
}

function parseDescribeInput(raw: unknown): DescribeToolInput {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("superlink_describe: input must be an object with peerId and description");
  }
  const { peerId, description } = raw as Record<string, unknown>;
  if (typeof peerId !== "string" || peerId.length === 0) {
    throw new Error("superlink_describe: peerId is required");
  }
  if (typeof description !== "string") {
    throw new Error("superlink_describe: description must be a string (empty string clears it)");
  }
  return { peerId, description };
}

function assertCurrentOrRefuse(owner: OwnerIdentityProvider): void {
  try {
    owner.assertInvocationCurrent();
  } catch {
    throw new Error("superlink_describe: refused — invocation is no longer current");
  }
}

export function createDescribeTool(deps: DescribeToolDeps): ToolDefinition {
  return {
    name: DESCRIBE_TOOL_NAME,
    description:
      "Set (or, with an empty string, clear) a paired peer's description — what that peer knows or can help with — so it can later be found by topic instead of by name. Owner-only.",
    handler: async (raw: unknown, owner: OwnerIdentityProvider): Promise<PeerView> => {
      if (!owner.senderIsOwner()) {
        throw new Error("superlink_describe: refused — caller is not the authenticated owner");
      }
      assertCurrentOrRefuse(owner);
      const input = parseDescribeInput(raw);
      const result = await deps.commands.describePeer(input.peerId, input.description);
      assertCurrentOrRefuse(owner);
      return result;
    },
  };
}

export function registerDescribeTool(host: OpenClawHost, commands: OwnerCommands): void {
  host.tools.registerTool(createDescribeTool({ commands }));
}
