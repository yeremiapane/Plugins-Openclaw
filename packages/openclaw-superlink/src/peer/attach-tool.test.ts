import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KeyObject } from "node:crypto";
import { ed25519FromSeed } from "../crypto/keys.js";
import { MAX_INLINE_ATTACHMENT_BYTES } from "../protocol/attachment.js";
import { InMemoryAttachStore } from "./attach-store.js";
import { PathSafetyError } from "./path-safety.js";
import {
  ATTACH_TOOL_NAME,
  MAX_ATTACH_BYTES,
  createAttachTool,
  registerAttachTool,
  type AttachToolDeps,
  type PeerAttachmentUploader,
} from "./attach-tool.js";
import type { OwnerIdentityProvider, OpenClawHost, ToolDefinition } from "../sdk/adapter.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "superlink-attach-tool-"));
}

class FakeUploader implements PeerAttachmentUploader {
  calls: Array<{
    bytes: Uint8Array;
    mimeType: string;
    name?: string;
    sha256: string;
    conversationId: string;
    peerId: string;
    privateKey: KeyObject;
  }> = [];
  nextId = "att-upload-1";
  async uploadPeerAttachment(params: {
    bytes: Uint8Array;
    mimeType: string;
    name?: string;
    sha256: string;
    conversationId: string;
    peerId: string;
    privateKey: KeyObject;
  }): Promise<{ id: string }> {
    this.calls.push(params);
    return { id: this.nextId };
  }
}

const unusedOwner: OwnerIdentityProvider = {
  senderIsOwner(): boolean {
    throw new Error("attach-tool must never consult owner identity");
  },
  assertInvocationCurrent(): void {
    throw new Error("attach-tool must never consult owner identity");
  },
};

function setup(workspaceRoot: string, over: Partial<AttachToolDeps> = {}) {
  const { privateKey } = ed25519FromSeed(new Uint8Array(32).fill(9));
  const uploader = new FakeUploader();
  const attachStore = new InMemoryAttachStore();
  const deps: AttachToolDeps = {
    workspaceRoots: [workspaceRoot],
    peerId: "peer-abc",
    privateKey,
    uploader,
    attachStore,
    ...over,
  };
  return { deps, uploader, attachStore, tool: createAttachTool(deps) };
}

test("small files are inlined: staged with base64 data, no upload call, confirmation never carries raw bytes", async () => {
  const root = tmp();
  try {
    writeFileSync(join(root, "notes.txt"), "hello world");
    const { tool, uploader, attachStore } = setup(root);
    const result = (await tool.handler(
      { conversationId: "conv-1", turnId: "turn-1", path: "notes.txt" },
      unusedOwner,
    )) as Record<string, unknown>;

    assert.equal(uploader.calls.length, 0);
    assert.equal(result["id"], undefined);
    assert.equal(result["mimeType"], "text/plain");
    assert.equal(result["name"], "notes.txt");
    assert.equal(result["sizeBytes"], "hello world".length);
    assert.equal(typeof result["sha256"], "string");
    assert.equal((result["sha256"] as string).length, 64);
    assert.equal("data" in result, false, "the confirmation must never echo raw bytes/base64 data");
    assert.ok(!JSON.stringify(result).includes(Buffer.from("hello world").toString("base64")));

    const staged = attachStore.list("conv-1", "turn-1");
    assert.equal(staged.length, 1);
    assert.equal(staged[0]!.data, Buffer.from("hello world").toString("base64"));
    assert.equal(staged[0]!.id, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("large files are uploaded via the injected uploader and staged by reference (id, no data)", async () => {
  const root = tmp();
  try {
    const big = Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES + 1, 7);
    writeFileSync(join(root, "big.bin"), big);
    const { tool, uploader, attachStore } = setup(root);
    const result = (await tool.handler(
      { conversationId: "conv-1", turnId: "turn-1", path: "big.bin" },
      unusedOwner,
    )) as Record<string, unknown>;

    assert.equal(uploader.calls.length, 1);
    const call = uploader.calls[0]!;
    assert.equal(call.conversationId, "conv-1");
    assert.equal(call.peerId, "peer-abc");
    assert.equal(call.mimeType, "application/octet-stream");
    assert.equal(call.name, "big.bin");
    assert.deepEqual(call.bytes, big);

    assert.equal(result["id"], "att-upload-1");
    assert.equal("data" in result, false);

    const staged = attachStore.list("conv-1", "turn-1");
    assert.equal(staged.length, 1);
    assert.equal(staged[0]!.id, "att-upload-1");
    assert.equal(staged[0]!.data, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mimeType is guessed from the file extension; an unknown extension falls back to application/octet-stream", async () => {
  const root = tmp();
  try {
    writeFileSync(join(root, "pic.png"), Buffer.from([1, 2, 3]));
    writeFileSync(join(root, "data.unknownext"), Buffer.from([1]));
    const { tool } = setup(root);

    const png = (await tool.handler({ conversationId: "c", turnId: "t1", path: "pic.png" }, unusedOwner)) as Record<
      string,
      unknown
    >;
    assert.equal(png["mimeType"], "image/png");

    const other = (await tool.handler(
      { conversationId: "c", turnId: "t2", path: "data.unknownext" },
      unusedOwner,
    )) as Record<string, unknown>;
    assert.equal(other["mimeType"], "application/octet-stream");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("path traversal outside the workspace root is rejected before any read, upload, or staging", async () => {
  const root = tmp();
  const outsideDir = tmp();
  try {
    writeFileSync(join(outsideDir, "secret.txt"), "top secret");
    const { tool, uploader, attachStore } = setup(root);
    await assert.rejects(
      async () => void (await tool.handler({ conversationId: "conv-1", turnId: "turn-1", path: "../../etc/passwd" }, unusedOwner)),
      PathSafetyError,
    );
    assert.equal(uploader.calls.length, 0);
    assert.deepEqual(attachStore.list("conv-1", "turn-1"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("rejects malformed input (missing conversationId/turnId/path) without touching the filesystem", async () => {
  const root = tmp();
  try {
    const { tool, uploader, attachStore } = setup(root);
    await assert.rejects(async () => void (await tool.handler({ turnId: "t", path: "a.txt" }, unusedOwner)), /conversationId/);
    await assert.rejects(async () => void (await tool.handler({ conversationId: "c", path: "a.txt" }, unusedOwner)), /turnId/);
    await assert.rejects(async () => void (await tool.handler({ conversationId: "c", turnId: "t" }, unusedOwner)), /path/);
    await assert.rejects(async () => void (await tool.handler(null, unusedOwner)), /input must be an object/);
    assert.equal(uploader.calls.length, 0);
    assert.deepEqual(attachStore.list("c", "t"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a nonexistent file is rejected with a generic, path-free error", async () => {
  const root = tmp();
  try {
    const { tool } = setup(root);
    await assert.rejects(
      async () => void (await tool.handler({ conversationId: "c", turnId: "t", path: "missing.txt" }, unusedOwner)),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.match(e.message, /could not read the file/);
        assert.doesNotMatch(e.message, /missing\.txt/);
        return true;
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a nested relative path under the workspace root is accepted", async () => {
  const root = tmp();
  try {
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "a.csv"), "a,b,c");
    const { tool, attachStore } = setup(root);
    const result = (await tool.handler(
      { conversationId: "c", turnId: "t", path: join("sub", "a.csv") },
      unusedOwner,
    )) as Record<string, unknown>;
    assert.equal(result["mimeType"], "text/csv");
    assert.equal(result["name"], "a.csv");
    assert.equal(attachStore.list("c", "t").length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file confined to a SECOND configured root (not the first) is accepted", async () => {
  const rootA = tmp();
  const rootB = tmp();
  try {
    writeFileSync(join(rootB, "generated.png"), Buffer.from([1, 2, 3]));
    const { tool, attachStore } = setup(rootA, { workspaceRoots: [rootA, rootB] });
    const result = (await tool.handler(
      { conversationId: "c", turnId: "t", path: join(rootB, "generated.png") },
      unusedOwner,
    )) as Record<string, unknown>;
    assert.equal(result["mimeType"], "image/png");
    assert.equal(attachStore.list("c", "t").length, 1);
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test("a file over the attachment limit is refused before upload", async () => {
  const root = tmp();
  try {
    writeFileSync(join(root, "huge.bin"), Buffer.alloc(MAX_ATTACH_BYTES + 1));
    const { tool, uploader, attachStore } = setup(root);
    await assert.rejects(
      async () => void (await tool.handler({ conversationId: "c", turnId: "t", path: "huge.bin" }, unusedOwner)),
      /larger than the attachment limit/,
    );
    assert.equal(uploader.calls.length, 0);
    assert.deepEqual(attachStore.list("c", "t"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("registerAttachTool registers exactly the superlink_attach tool on the host", () => {
  const root = tmp();
  try {
    const registered: ToolDefinition[] = [];
    const host: OpenClawHost = {
      tools: { registerTool: (d) => void registered.push(d) },
      commands: { registerCommand: () => {} },
      services: { registerService: () => {} },
    };
    const { deps } = setup(root);
    registerAttachTool(host, deps);
    assert.equal(registered.length, 1);
    assert.equal(registered[0]!.name, ATTACH_TOOL_NAME);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
