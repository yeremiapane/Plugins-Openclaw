import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, readFileSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WorkspaceAttachmentSink,
  WorkspaceAttachmentSinkError,
  DEFAULT_MAX_TOTAL_BYTES_PER_CONVERSATION,
} from "./attachment-sink.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "superlink-attachment-sink-"));
}

test("write() writes bytes under <root>/attachments/<conversationId>/<name> and returns that path", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root });
    const bytes = new TextEncoder().encode("hello world");
    const { path } = await sink.write("conv-1", "notes.txt", "text/plain", bytes);
    assert.equal(path, join(root, "attachments", "conv-1", "notes.txt"));
    assert.equal(readFileSync(path, "utf8"), "hello world");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write() creates directories as needed", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root });
    await sink.write("conv-new", "a.txt", "text/plain", new Uint8Array([1, 2, 3]));
    assert.ok(statSync(join(root, "attachments", "conv-new")).isDirectory());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write() neutralises path traversal in name instead of escaping the conversation directory", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root });
    const bytes = new TextEncoder().encode("pwned?");
    const { path } = await sink.write("conv-1", "../../etc/passwd", "text/plain", bytes);
    assert.equal(path, join(root, "attachments", "conv-1", "passwd"));
    assert.ok(path.startsWith(join(root, "attachments", "conv-1")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write() neutralises a Windows-style traversal/absolute-path name", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root });
    const bytes = new Uint8Array([9, 9, 9]);
    const { path } = await sink.write("conv-1", "..\\..\\windows\\system32\\config", "application/octet-stream", bytes);
    assert.equal(path, join(root, "attachments", "conv-1", "config"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write() falls back to a generated name when name is absent or unsafe (e.g. '..')", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root });
    const bytes = new TextEncoder().encode("content");

    const { path: p1 } = await sink.write("conv-1", undefined, "text/plain", bytes);
    assert.match(p1, /attachment-[0-9a-f]{16}\.txt$/);

    const { path: p2 } = await sink.write("conv-2", "..", "application/json", bytes);
    assert.match(p2, /attachment-[0-9a-f]{16}\.json$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write() rejects a null byte in name by falling back to a generated name", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root });
    const bytes = new Uint8Array([1]);
    const { path } = await sink.write("conv-1", "evil\u0000.txt", "text/plain", bytes);
    assert.equal(path, join(root, "attachments", "conv-1", "evil_.txt"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write() does not overwrite on a name collision; it appends a disambiguating suffix", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root });
    const first = await sink.write("conv-1", "report.txt", "text/plain", new TextEncoder().encode("first"));
    const second = await sink.write("conv-1", "report.txt", "text/plain", new TextEncoder().encode("second"));
    assert.equal(first.path, join(root, "attachments", "conv-1", "report.txt"));
    assert.equal(second.path, join(root, "attachments", "conv-1", "report-2.txt"));
    assert.equal(readFileSync(first.path, "utf8"), "first");
    assert.equal(readFileSync(second.path, "utf8"), "second");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write() enforces a per-conversation total-byte cap and rejects before writing", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root, maxTotalBytesPerConversation: 10 });
    await sink.write("conv-1", "a.bin", "application/octet-stream", new Uint8Array(6));
    await assert.rejects(
      () => sink.write("conv-1", "b.bin", "application/octet-stream", new Uint8Array(6)),
      WorkspaceAttachmentSinkError,
    );
    assert.equal(statSync(join(root, "attachments", "conv-1")).isDirectory(), true);
    const entries = readFileSync(join(root, "attachments", "conv-1", "a.bin")).length;
    assert.equal(entries, 6);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write() keeps per-conversation caps independent across conversations", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root, maxTotalBytesPerConversation: 10 });
    await sink.write("conv-1", "a.bin", "application/octet-stream", new Uint8Array(8));
    const { path } = await sink.write("conv-2", "b.bin", "application/octet-stream", new Uint8Array(8));
    assert.equal(path, join(root, "attachments", "conv-2", "b.bin"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write() enforces a cap across conversations and drops folders older than the age limit", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root, maxTotalBytes: 10, maxTotalBytesPerConversation: 100, maxAgeMs: 60_000 });
    await sink.write("conv-1", "a.bin", "application/octet-stream", new Uint8Array(8));
    await assert.rejects(
      () => sink.write("conv-2", "b.bin", "application/octet-stream", new Uint8Array(8)),
      WorkspaceAttachmentSinkError,
    );
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(root, "attachments", "conv-1", "a.bin"), old, old);
    const { path } = await sink.write("conv-2", "b.bin", "application/octet-stream", new Uint8Array(8));
    assert.equal(path, join(root, "attachments", "conv-2", "b.bin"));
    assert.equal(existsSync(join(root, "attachments", "conv-1")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write() refuses a conversationId that is not a safe path segment", async () => {
  const root = tmp();
  try {
    const sink = new WorkspaceAttachmentSink({ workspaceRoot: root });
    await assert.rejects(
      () => sink.write("../escape", "a.txt", "text/plain", new Uint8Array([1])),
      WorkspaceAttachmentSinkError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("DEFAULT_MAX_TOTAL_BYTES_PER_CONVERSATION is a positive, documented constant", () => {
  assert.ok(DEFAULT_MAX_TOTAL_BYTES_PER_CONVERSATION > 26_214_400);
});
