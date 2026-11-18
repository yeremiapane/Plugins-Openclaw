// Caches downloaded Hub attachments in confined owner workspace paths.

import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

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

function sanitizeSuffix(rawName: string | undefined, mimeType: string): string {
  if (typeof rawName === "string" && rawName.length > 0) {
    const segments = rawName.split(/[/\\]+/);
    const last = segments[segments.length - 1] ?? "";
    const cleaned = last.replace(FORBIDDEN_CHARS_RE, "_").trim().replace(/^\.+/, "");
    if (cleaned.length > 0 && cleaned !== "." && cleaned !== "..") return cleaned.slice(0, 200);
  }
  return `attachment.${extensionForMimeType(mimeType)}`;
}

export class OwnerAttachmentSinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerAttachmentSinkError";
  }
}

export interface OwnerAttachmentSink {
  ensure(
    conversationId: string,
    attachmentId: string,
    name: string | undefined,
    mimeType: string,
    fetchBytes: () => Promise<Uint8Array>,
  ): Promise<{ path: string }>;
}

export interface WorkspaceOwnerAttachmentSinkOptions {
  workspaceRoot: string;
}

export class WorkspaceOwnerAttachmentSink implements OwnerAttachmentSink {
  private readonly workspaceRoot: string;

  constructor(opts: WorkspaceOwnerAttachmentSinkOptions) {
    if (!opts.workspaceRoot) throw new Error("WorkspaceOwnerAttachmentSink: workspaceRoot is required");
    this.workspaceRoot = opts.workspaceRoot;
  }

  async ensure(
    conversationId: string,
    attachmentId: string,
    name: string | undefined,
    mimeType: string,
    fetchBytes: () => Promise<Uint8Array>,
  ): Promise<{ path: string }> {
    if (!CONVERSATION_ID_RE.test(conversationId)) {
      throw new OwnerAttachmentSinkError("refusing to write attachment: unsafe conversationId");
    }
    if (!ATTACHMENT_ID_RE.test(attachmentId)) {
      throw new OwnerAttachmentSinkError("refusing to write attachment: unsafe attachmentId");
    }

    // One directory per attachment keeps the ORIGINAL file name (no "att_<id>-" prefix) and stays collision-free.
    const conversationDir = join(this.workspaceRoot, "attachments", conversationId, attachmentId);
    const suffix = sanitizeSuffix(name, mimeType);
    const finalPath = join(conversationDir, suffix);

    if (existsSync(finalPath)) return { path: finalPath };

    const bytes = await fetchBytes();
    mkdirSync(conversationDir, { recursive: true, mode: 0o700 });
    writeFileSync(finalPath, bytes, { mode: 0o600 });
    return { path: finalPath };
  }
}
