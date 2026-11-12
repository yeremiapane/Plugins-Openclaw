// Read-only peer listing tool gated by owner identity.

import type { OwnerIdentityProvider, ToolDefinition } from "../sdk/adapter.js";
import type { OpenClawHost } from "../sdk/adapter.js";
import type { OwnerCommands } from "./commands.js";
import type { ListPeersResponse } from "../hub-client/types.js";

export const PEERS_TOOL_NAME = "superlink_peers";

export interface PeersToolDeps {
  commands: OwnerCommands;
}

export function createPeersTool(deps: PeersToolDeps): ToolDefinition {
  return {
    name: PEERS_TOOL_NAME,
    description:
      "List paired peers (id, label, status, and an optional owner-authored description of what each peer knows/does). Use the description to route a topic-based question to the right peer when the owner does not name one explicitly.",
    handler: async (_raw: unknown, owner: OwnerIdentityProvider): Promise<ListPeersResponse> => {
      if (!owner.senderIsOwner()) {
        throw new Error("superlink_peers: refused — caller is not the authenticated owner");
      }
      return deps.commands.listPeers();
    },
  };
}

export function registerPeersTool(host: OpenClawHost, commands: OwnerCommands): void {
  host.tools.registerTool(createPeersTool({ commands }));
}
