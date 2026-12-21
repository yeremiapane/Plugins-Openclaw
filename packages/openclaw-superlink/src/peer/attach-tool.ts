// Stages confined workspace files for the next peer answer.

import { createHash } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { OpenClawHost, OwnerIdentityProvider, ToolDefinition } from "../sdk/adapter.js";
import { MAX_INLINE_ATTACHMENT_BYTES, type AttachmentRef } from "../protocol/attachment.js";
import type { AttachStore } from "./attach-store.js";
import { realpathWithinWorkspace, resolveWithinAnyWorkspace } from "./path-safety.js";

export const ATTACH_TOOL_NAME = "superlink_attach";

/** Same ceiling as the Hub's default attachment body. */
export const MAX_ATTACH_BYTES = 25 * 1024 * 1024;

export interface PeerAttachmentUploader {
  uploadPeerAttachment(params: {
    bytes: Uint8Array;
    mimeType: string;
    name?: string;
    sha256: string;
    conversationId: string;
    peerId: string;
    privateKey: KeyObject;
  }): Promise<{ id: string }>;
}

export interface AttachToolDeps {
  workspaceRoots: readonly string[];
  peerId: string;
  privateKey: KeyObject;
  uploader: PeerAttachmentUploader;
  attachStore: AttachStore;
}

export interface AttachToolInput {
  conversationId: string;
  turnId: string;
  path: string;
}

export interface AttachToolResult {
  id?: string;
  mimeType: string;
  name?: string;
  sizeBytes: number;
  sha256: string;
}

function parseAttachToolInput(raw: unknown): AttachToolInput {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("superlink_attach: input must be an object with conversationId, turnId and path");
  }
  const { conversationId, turnId, path } = raw as Record<string, unknown>;
  if (typeof conversationId !== "string" || conversationId.length === 0) {
    throw new Error("superlink_attach: conversationId is required");
  }
  if (typeof turnId !== "string" || turnId.length === 0) {
    throw new Error("superlink_attach: turnId is required");
  }
  if (typeof path !== "string" || path.length === 0) {
    throw new Error("superlink_attach: path is required");
  }
  return { conversationId, turnId, path };
}

const MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  txt: "text/plain",
  csv: "text/csv",
  html: "text/html",
  json: "application/json",
  pdf: "application/pdf",
  zip: "application/zip",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

function guessMimeType(path: string): string {
  const dot = path.lastIndexOf(".");
  if (dot < 0 || dot === path.length - 1) return "application/octet-stream";
  const ext = path.slice(dot + 1).toLowerCase();
  return MIME_TYPES_BY_EXTENSION[ext] ?? "application/octet-stream";
}

function toToolResult(ref: AttachmentRef): AttachToolResult {
  const result: AttachToolResult = { mimeType: ref.mimeType, sizeBytes: ref.sizeBytes, sha256: ref.sha256 };
  if (ref.id !== undefined) result.id = ref.id;
  if (ref.name !== undefined) result.name = ref.name;
  return result;
}

export function createAttachTool(deps: AttachToolDeps): ToolDefinition {
  return {
    name: ATTACH_TOOL_NAME,
    description:
      "Attach a local workspace file so it is sent to the owner alongside the next answer on this conversation/turn.",
    // Peer-side tools have no owner identity to gate on.
    handler: async (raw: unknown, _owner: OwnerIdentityProvider): Promise<AttachToolResult> => {
      const input = parseAttachToolInput(raw);
      const lexicalPath = resolveWithinAnyWorkspace(deps.workspaceRoots, input.path);
      let resolvedPath: string;
      try {
        resolvedPath = realpathWithinWorkspace(lexicalPath, deps.workspaceRoots);
      } catch {
        throw new Error("superlink_attach: could not read the file at the given path");
      }

      let bytes: Uint8Array;
      try {
        const info = statSync(resolvedPath);
        if (!info.isFile()) throw new Error("not a file");
        if (info.size > MAX_ATTACH_BYTES) throw new Error("too large");
        bytes = readFileSync(resolvedPath);
      } catch (err) {
        // Secret/path-free: never echo the resolved (or input) path back.
        if (err instanceof Error && err.message === "too large") {
          throw new Error("superlink_attach: the file is larger than the attachment limit");
        }
        throw new Error("superlink_attach: could not read the file at the given path");
      }

      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const mimeType = guessMimeType(input.path);
      const name = basename(input.path);

      let ref: AttachmentRef;
      if (bytes.length <= MAX_INLINE_ATTACHMENT_BYTES) {
        ref = { mimeType, name, sizeBytes: bytes.length, sha256, data: Buffer.from(bytes).toString("base64") };
      } else {
        const uploaded = await deps.uploader.uploadPeerAttachment({
          bytes,
          mimeType,
          name,
          sha256,
          conversationId: input.conversationId,
          peerId: deps.peerId,
          privateKey: deps.privateKey,
        });
        ref = { id: uploaded.id, mimeType, name, sizeBytes: bytes.length, sha256 };
      }

      deps.attachStore.add(input.conversationId, input.turnId, ref);
      return toToolResult(ref);
    },
  };
}

export function registerAttachTool(host: OpenClawHost, deps: AttachToolDeps): void {
  host.tools.registerTool(createAttachTool(deps));
}
