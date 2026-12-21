// Values the installer makes up so the user never has to: passwords and tokens from the OS random source.

import { randomBytes, randomInt } from "node:crypto";

// No 0/O/1/l/I: a password the user has to read off a screen and type must not be ambiguous.
const PASSWORD_ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function randomPassword(length = 20): string {
  if (length < 12) throw new Error("a generated password must be at least 12 characters");
  let out = "";
  for (let i = 0; i < length; i++) out += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  return out;
}

/** A bearer token: 32 random bytes, hex. */
export function randomToken(): string {
  return randomBytes(32).toString("hex");
}
