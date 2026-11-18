import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceOwnerAttachmentSink, OwnerAttachmentSinkError } from "./attachment-sink.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "superlink-owner-attachment-sink-"));
}

function countingFetcher(bytes: Uint8Array): { fetchBytes: () => Promise<Uint8Array>; calls: number[] } {
  const calls: number[] = [];
  return {
    fetchBytes: async () => {
      calls.push(calls.length + 1);
      return bytes;
    },
    calls,
  };
}

test("ensure() writes bytes under <root>/attachments/<conversationId>/<attachmentId>/<name>", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceOwnerAttachmentSink({ workspaceRoot: root });
    const bytes = new TextEncoder().encode("hello world");
    const { path } = await sink.ensure("conv-1", "att-1", "notes.txt", "text/plain", async () => bytes);
    assert.equal(path, join(root, "attachments", "conv-1", "att-1", "notes.txt"));
    assert.equal(readFileSync(path, "utf8"), "hello world");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensure() falls back to a mime-derived name when name is absent", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceOwnerAttachmentSink({ workspaceRoot: root });
    const { path } = await sink.ensure("conv-1", "att-2", undefined, "image/png", async () => new Uint8Array([1, 2, 3]));
    assert.equal(path, join(root, "attachments", "conv-1", "att-2", "attachment.png"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensure() is idempotent: a second call for the same attachment id never re-fetches bytes", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceOwnerAttachmentSink({ workspaceRoot: root });
    const { fetchBytes, calls } = countingFetcher(new TextEncoder().encode("v1"));

    const first = await sink.ensure("conv-1", "att-3", "f.txt", "text/plain", fetchBytes);
    const second = await sink.ensure("conv-1", "att-3", "f.txt", "text/plain", fetchBytes);

    assert.equal(first.path, second.path);
    assert.equal(calls.length, 1, "fetchBytes must only run on the first ensure() for a given attachment id");
    assert.equal(readFileSync(first.path, "utf8"), "v1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensure() neutralises path traversal in name instead of escaping the conversation directory", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceOwnerAttachmentSink({ workspaceRoot: root });
    const { path } = await sink.ensure("conv-1", "att-4", "../../etc/passwd", "text/plain", async () => new Uint8Array([1]));
    assert.equal(path, join(root, "attachments", "conv-1", "att-4", "passwd"));
    assert.ok(path.startsWith(join(root, "attachments", "conv-1")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensure() refuses a conversationId that is not a safe path segment", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceOwnerAttachmentSink({ workspaceRoot: root });
    await assert.rejects(
      () => sink.ensure("../escape", "att-5", "a.txt", "text/plain", async () => new Uint8Array([1])),
      OwnerAttachmentSinkError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensure() refuses an attachmentId that is not a safe path segment", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceOwnerAttachmentSink({ workspaceRoot: root });
    await assert.rejects(
      () => sink.ensure("conv-1", "../escape", "a.txt", "text/plain", async () => new Uint8Array([1])),
      OwnerAttachmentSinkError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
