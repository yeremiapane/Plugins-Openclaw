// Compact, versioned invite code; the token is intentionally recoverable by the peer.

import { isValidHubBaseUrl } from "./identity.js";

const PREFIX = "sl1.";
const MAX_CODE_LENGTH = 8_192;
const MAX_TOKEN_LENGTH = 4_096;

export interface InviteCodePayload {
  hub: string;
  token: string;
}

function validToken(token: unknown): token is string {
  return (
    typeof token === "string" &&
    token.length > 0 &&
    token.length <= MAX_TOKEN_LENGTH &&
    !/[\u0000-\u001f\u007f]/.test(token)
  );
}

function assertPayload(value: unknown): asserts value is { v: 1; hub: string; token: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid invite code");
  }
  const obj = value as Record<string, unknown>;
  if (
    Object.keys(obj).length !== 3 ||
    obj["v"] !== 1 ||
    !isValidHubBaseUrl(obj["hub"]) ||
    !validToken(obj["token"])
  ) {
    throw new Error("invalid invite code");
  }
}

export function encodeInviteCode(invite: InviteCodePayload): string {
  assertPayload({ v: 1, hub: invite.hub, token: invite.token });
  const encoded = Buffer.from(JSON.stringify({ v: 1, hub: invite.hub, token: invite.token }), "utf8").toString("base64url");
  const code = `${PREFIX}${encoded}`;
  if (code.length > MAX_CODE_LENGTH) throw new Error("invalid invite code");
  return code;
}

export function decodeInviteCode(code: string): InviteCodePayload {
  if (typeof code !== "string" || code.length > MAX_CODE_LENGTH || !code.startsWith(PREFIX)) {
    throw new Error("invalid invite code");
  }
  const encoded = code.slice(PREFIX.length);
  if (encoded.length === 0 || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error("invalid invite code");
  try {
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) throw new Error("invalid invite code");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    assertPayload(value);
    return { hub: value.hub, token: value.token };
  } catch {
    throw new Error("invalid invite code");
  }
}