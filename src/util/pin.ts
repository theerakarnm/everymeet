import { randomBytes } from "node:crypto";

/** Unguessable meeting id used in R2 keys and API paths. */
export function newSessionId(): string {
  return randomBytes(12).toString("base64url");
}

export const SESSION_ID_RE = /^[A-Za-z0-9_-]{16}$/;
