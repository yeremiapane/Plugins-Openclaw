// Shape validation only; the Hub authorizes blob ownership.

export const MAX_INLINE_ATTACHMENT_BYTES = 65536;

export interface AttachmentRef {
  id?: string;
  mimeType: string;
  name?: string;
  sizeBytes: number;
  sha256: string;
  data?: string;
}

const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})?$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseOneAttachmentRef(raw: unknown, index: number): AttachmentRef {
  if (!isPlainObject(raw)) {
    throw new Error(`attachment[${index}]: must be an object`);
  }
  const { id, mimeType, name, sizeBytes, sha256, data } = raw;

  if (typeof mimeType !== "string" || mimeType.trim().length === 0) {
    throw new Error(`attachment[${index}]: mimeType is required`);
  }
  if (typeof sizeBytes !== "number" || !Number.isInteger(sizeBytes)) {
    throw new Error(`attachment[${index}]: sizeBytes must be an integer`);
  }
  if (sizeBytes < 0) {
    throw new Error(`attachment[${index}]: sizeBytes must be >= 0`);
  }
  if (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)) {
    throw new Error(`attachment[${index}]: sha256 must be 64 hex characters (32 bytes)`);
  }
  if (id !== undefined && typeof id !== "string") {
    throw new Error(`attachment[${index}]: id must be a string`);
  }
  if (data !== undefined && typeof data !== "string") {
    throw new Error(`attachment[${index}]: data must be a string`);
  }
  if (name !== undefined && typeof name !== "string") {
    throw new Error(`attachment[${index}]: name must be a string`);
  }

  const hasId = typeof id === "string" && id.length > 0;
  const hasData = typeof data === "string" && data.length > 0;
  if (hasId === hasData) {
    throw new Error(`attachment[${index}]: must set exactly one of id or data`);
  }
  if (hasData) {
    const d = data as string;
    if (!BASE64_RE.test(d)) {
      throw new Error(`attachment[${index}]: data is not valid base64`);
    }
    const decodedBytes = Buffer.from(d, "base64").length;
    if (decodedBytes > MAX_INLINE_ATTACHMENT_BYTES) {
      throw new Error(
        `attachment[${index}]: inline data exceeds MAX_INLINE_ATTACHMENT_BYTES (${decodedBytes} > ${MAX_INLINE_ATTACHMENT_BYTES})`,
      );
    }
  }

  const ref: AttachmentRef = { mimeType, sizeBytes, sha256 };
  if (hasId) ref.id = id as string;
  if (hasData) ref.data = data as string;
  if (typeof name === "string") ref.name = name;
  return ref;
}

export function parseAttachmentRefs(value: unknown): AttachmentRef[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("attachments: must be an array");
  }
  return value.map((entry, index) => parseOneAttachmentRef(entry, index));
}
