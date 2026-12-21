// Confines preverified attachments to isolated, quota-bound workspace paths.

import { mkdirSync, existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export interface AttachmentSink {
  write(
    conversationId: string,
    name: string | undefined,
    mimeType: string,
    bytes: Uint8Array,
  ): Promise<{ path: string }>;
}

export class WorkspaceAttachmentSinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceAttachmentSinkError";
  }
}

export const DEFAULT_MAX_TOTAL_BYTES_PER_CONVERSATION = 10 * 26_214_400;
/** Across every conversation. Two full conversations, not an unbounded pile. */
export const DEFAULT_MAX_TOTAL_BYTES = 2 * DEFAULT_MAX_TOTAL_BYTES_PER_CONVERSATION;
/** Matches the Hub attachment lifetime. Older conversation folders are removed on the next write. */
export const DEFAULT_MAX_AGE_MS = 72 * 60 * 60 * 1000;

// Envelope validation does not make conversationId path-safe.
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

const FORBIDDEN_CHARS_RE = /[\x00-\x1f<>:"/\\|?*]/g;

const MIME_EXTENSIONS: Record<string, string> = {
  "text/plain": "txt",
  "text/csv": "csv",
  "text/html": "html",
  "application/json": "json",
  "application/pdf": "pdf",
  "application/zip": "zip",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function extensionForMimeType(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_EXTENSIONS[base] ?? "bin";
}

function sanitizeBaseName(rawName: string | undefined): string | null {
  if (typeof rawName !== "string" || rawName.length === 0) return null;
  const segments = rawName.split(/[/\\]+/);
  const last = segments[segments.length - 1] ?? "";
  const cleaned = last.replace(FORBIDDEN_CHARS_RE, "_").trim().replace(/\.+$/, "");
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") return null;
  return cleaned.slice(0, 200);
}

function generatedBaseName(bytes: Uint8Array, mimeType: string): string {
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  return `attachment-${hash}.${extensionForMimeType(mimeType)}`;
}

function splitExtension(name: string): { stem: string; ext: string } {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return { stem: name, ext: "" };
  return { stem: name.slice(0, idx), ext: name.slice(idx + 1) };
}

const MAX_COLLISION_ATTEMPTS = 10_000;

function pickNonCollidingName(dir: string, baseName: string): string {
  const { stem, ext } = splitExtension(baseName);
  for (let n = 1; n <= MAX_COLLISION_ATTEMPTS; n++) {
    const candidate = n === 1 ? baseName : ext ? `${stem}-${n}.${ext}` : `${stem}-${n}`;
    if (!existsSync(join(dir, candidate))) return candidate;
  }
  throw new WorkspaceAttachmentSinkError(
    `could not find a non-colliding name for ${baseName} after ${MAX_COLLISION_ATTEMPTS} attempts`,
  );
}

function currentTotalBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    total += statSync(join(dir, entry.name)).size;
  }
  return total;
}

export interface WorkspaceAttachmentSinkOptions {
  workspaceRoot: string;
  maxTotalBytesPerConversation?: number;
  maxTotalBytes?: number;
  maxAgeMs?: number;
}

export class WorkspaceAttachmentSink implements AttachmentSink {
  private readonly workspaceRoot: string;
  private readonly maxTotalBytesPerConversation: number;
  private readonly maxTotalBytes: number;
  private readonly maxAgeMs: number;

  constructor(opts: WorkspaceAttachmentSinkOptions) {
    if (!opts.workspaceRoot) throw new Error("WorkspaceAttachmentSink: workspaceRoot is required");
    this.workspaceRoot = opts.workspaceRoot;
    this.maxTotalBytesPerConversation = opts.maxTotalBytesPerConversation ?? DEFAULT_MAX_TOTAL_BYTES_PER_CONVERSATION;
    this.maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  }

  async write(
    conversationId: string,
    name: string | undefined,
    mimeType: string,
    bytes: Uint8Array,
  ): Promise<{ path: string }> {
    if (!CONVERSATION_ID_RE.test(conversationId)) {
      throw new WorkspaceAttachmentSinkError(`refusing to write attachment: unsafe conversationId`);
    }

    const kept = this.sweepOld();
    if (kept + bytes.length > this.maxTotalBytes) {
      throw new WorkspaceAttachmentSinkError(
        `attachment rejected: writing ${bytes.length} byte(s) would exceed the ${this.maxTotalBytes} byte cap for saved files`,
      );
    }

    const conversationDir = join(this.workspaceRoot, "attachments", conversationId);
    const existingTotal = currentTotalBytes(conversationDir);
    if (existingTotal + bytes.length > this.maxTotalBytesPerConversation) {
      throw new WorkspaceAttachmentSinkError(
        `attachment rejected: writing ${bytes.length} byte(s) would exceed the ` +
          `${this.maxTotalBytesPerConversation} byte cap for conversation ${conversationId} ` +
          `(already holds ${existingTotal} byte(s))`,
      );
    }

    const safeBaseName = sanitizeBaseName(name) ?? generatedBaseName(bytes, mimeType);
    mkdirSync(conversationDir, { recursive: true, mode: 0o700 });
    const finalName = pickNonCollidingName(conversationDir, safeBaseName);
    const finalPath = join(conversationDir, finalName);
    writeFileSync(finalPath, bytes, { mode: 0o600 });
    return { path: finalPath };
  }

  /** Drops conversation folders whose newest file is older than maxAgeMs. Returns the bytes still kept. */
  private sweepOld(): number {
    const root = join(this.workspaceRoot, "attachments");
    if (!existsSync(root)) return 0;
    const cutoff = Date.now() - this.maxAgeMs;
    let total = 0;
    for (const conv of readdirSync(root, { withFileTypes: true })) {
      if (!conv.isDirectory()) continue;
      const dir = join(root, conv.name);
      let newest = 0;
      let bytes = 0;
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (!file.isFile()) continue;
        const info = statSync(join(dir, file.name));
        bytes += info.size;
        if (info.mtimeMs > newest) newest = info.mtimeMs;
      }
      if (newest > 0 && newest < cutoff) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      total += bytes;
    }
    return total;
  }
}
