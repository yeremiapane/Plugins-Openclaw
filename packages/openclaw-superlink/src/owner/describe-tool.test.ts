import { test } from "node:test";
import assert from "node:assert/strict";
import { HubClient, type FetchLike } from "../hub-client/client.js";
import { OwnerCommands } from "./commands.js";
import { LiveGuardSigner } from "./guard.js";
import { ownerIdentityFromSeed } from "./identity.js";
import { createDescribeTool, DESCRIBE_TOOL_NAME } from "./describe-tool.js";
import type { OwnerIdentityProvider } from "../sdk/adapter.js";

const BASE = "https://hub.example.com";
const identity = ownerIdentityFromSeed(new Uint8Array(32).fill(5));

const STALE_SECRET = "STALE-SESSION-SECRET-xyz";

interface Captured {
  url: string;
  body: any;
}

function fakeFetch(): { fetch: FetchLike; seen: Captured[] } {
  const seen: Captured[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url, body: init.body === undefined ? undefined : JSON.parse(init.body as string) });
    return new Response(
      JSON.stringify({ id: "peer-1", label: "laptop", status: "active", description: "ahli matematika", createdAt: "2026-01-01T00:00:00Z" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  return { fetch, seen };
}

function makeCommands(fetch: FetchLike): OwnerCommands {
  const client = new HubClient({ baseUrl: BASE, fetch, bearer: "b" });
  const guard = new LiveGuardSigner({ signer: identity, randomBytes: (n) => new Uint8Array(n).fill(1), now: () => 0 });
  return new OwnerCommands({ client, identity, guard });
}

function owner(senderIsOwner: boolean, currentThrows: boolean): OwnerIdentityProvider {
  return {
    senderIsOwner: () => senderIsOwner,
    assertInvocationCurrent: () => {
      if (currentThrows) throw new Error(STALE_SECRET);
    },
  };
}

// Becomes stale while the Hub request is in flight.
function ownerGoesStaleAfterFirstCheck(): OwnerIdentityProvider {
  let calls = 0;
  return {
    senderIsOwner: () => true,
    assertInvocationCurrent: () => {
      calls += 1;
      if (calls > 1) throw new Error(STALE_SECRET);
    },
  };
}

test(`${DESCRIBE_TOOL_NAME} refuses a non-owner caller and issues NO request`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createDescribeTool({ commands: makeCommands(fetch) });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "peer-1", description: "x" }, owner(false, false))),
    (e: unknown) => e instanceof Error && /not the authenticated owner/.test(e.message),
  );
  assert.equal(seen.length, 0, "non-owner must not reach the Hub");
});

test(`${DESCRIBE_TOOL_NAME} refuses when invocation is not current (pre-call), leaking no secret`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createDescribeTool({ commands: makeCommands(fetch) });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "peer-1", description: "x" }, owner(true, true))),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.ok(!e.message.includes(STALE_SECRET), "refusal must not echo the host error detail");
      assert.ok(!(e.stack ?? "").includes(STALE_SECRET));
      return true;
    },
  );
  assert.equal(seen.length, 0, "stale invocation must not reach the Hub");
});

test(`${DESCRIBE_TOOL_NAME} describes only when BOTH identity and live-intent pass`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createDescribeTool({ commands: makeCommands(fetch) });
  const res = (await tool.handler({ peerId: "peer-1", description: "ahli matematika" }, owner(true, false))) as {
    id: string;
    description?: string;
  };
  assert.equal(res.id, "peer-1");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, `${BASE}/v1/peers/peer-1/description`);
  assert.equal(seen[0]!.body.description, "ahli matematika");
  assert.ok(seen[0]!.body.liveGuard, "a live-guard must be minted once both gates pass");
});

test(`${DESCRIBE_TOOL_NAME} accepts an empty-string description to clear it`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createDescribeTool({ commands: makeCommands(fetch) });
  await tool.handler({ peerId: "peer-1", description: "" }, owner(true, false));
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.body.description, "");
});

test(`${DESCRIBE_TOOL_NAME} rejects a missing peerId only after the identity gates pass`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createDescribeTool({ commands: makeCommands(fetch) });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "", description: "x" }, owner(true, false))),
    /peerId/,
  );
  assert.equal(seen.length, 0);
});

test(`${DESCRIBE_TOOL_NAME} rejects a non-string description, issuing no request`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createDescribeTool({ commands: makeCommands(fetch) });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "peer-1", description: 123 }, owner(true, false))),
    /description/,
  );
  assert.equal(seen.length, 0);
});

test(`${DESCRIBE_TOOL_NAME} refuses if the invocation goes stale while the Hub call is in flight`, async () => {
  const { fetch, seen } = fakeFetch();
  const tool = createDescribeTool({ commands: makeCommands(fetch) });
  await assert.rejects(
    () => Promise.resolve(tool.handler({ peerId: "peer-1", description: "x" }, ownerGoesStaleAfterFirstCheck())),
    (e: unknown) => {
      assert.ok(e instanceof Error && /no longer current/.test(e.message));
      assert.ok(!e.message.includes(STALE_SECRET), "refusal must not echo the host error detail");
      return true;
    },
  );
  assert.equal(seen.length, 1, "the Hub call was issued before the post-check caught the staleness");
});
