import { test } from "node:test";
import assert from "node:assert/strict";
import { HubClient, type FetchLike } from "../hub-client/client.js";
import { OwnerCommands } from "./commands.js";
import { LiveGuardSigner } from "./guard.js";
import { ownerIdentityFromSeed } from "./identity.js";
import { createPeersTool, PEERS_TOOL_NAME } from "./peers-tool.js";
import type { OwnerIdentityProvider } from "../sdk/adapter.js";
import type { ListPeersResponse } from "../hub-client/types.js";

const BASE = "https://hub.example.com";
const identity = ownerIdentityFromSeed(new Uint8Array(32).fill(5));

const PEERS_BODY: ListPeersResponse = {
  peers: [
    { id: "peer_1", label: "host-b", status: "active", createdAt: "2026-01-01T00:00:00Z" },
    { id: "peer_2", label: "host-c", status: "offline", createdAt: "2026-01-01T00:00:00Z" },
  ],
};

interface Captured {
  url: string;
}

function fakeFetch(): { fetch: FetchLike; seen: Captured[] } {
  const seen: Captured[] = [];
  const fetch: FetchLike = async (url) => {
    seen.push({ url });
    return new Response(JSON.stringify(PEERS_BODY), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { fetch, seen };
}

function makeCommands(fetch: FetchLike): OwnerCommands {
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: "b" });
  const guard = new LiveGuardSigner({ signer: identity, randomBytes: (n) => new Uint8Array(n).fill(1), now: () => 0 });
  return new OwnerCommands({ client, identity, guard });
}

function owner(senderIsOwner: boolean): OwnerIdentityProvider {
  return {
    senderIsOwner: () => senderIsOwner,
    assertInvocationCurrent: () => {},
  };
}

test(`${PEERS_TOOL_NAME} refuses a non-owner caller and issues NO request`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createPeersTool({ commands: makeCommands(fetch) });
  await assert.rejects(
    () => Promise.resolve(tool.handler(undefined, owner(false))),
    (e: unknown) => e instanceof Error && /not the authenticated owner/.test(e.message),
  );
  assert.equal(seen.length, 0, "non-owner must not reach the Hub");
});

test(`${PEERS_TOOL_NAME} returns the peer list, with labels, when the caller is the owner`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createPeersTool({ commands: makeCommands(fetch) });
  const res = (await tool.handler(undefined, owner(true))) as ListPeersResponse;
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, `${BASE}/v1/peers`);
  assert.equal(res.peers.length, 2);
  assert.equal(res.peers[0]!.label, "host-b");
  assert.equal(res.peers[1]!.label, "host-c");
});
