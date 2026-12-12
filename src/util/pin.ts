import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Unguessable meeting id used in R2 keys and API paths. */
export function newSessionId(): string {
  return randomBytes(12).toString("base64url");
}

export const SESSION_ID_RE = /^[A-Za-z0-9_-]{16}$/;

/** Signed cookie value: "<expiresAt>.<hmac>" bound to one meeting id. */
export function signAccess(sessionId: string, secret: string, ttlMs: number): string {
  const exp = Date.now() + ttlMs;
  const mac = createHmac("sha256", secret).update(`${sessionId}.${exp}`).digest("base64url");
  return `${exp}.${mac}`;
}

export function verifyAccess(sessionId: string, value: string | undefined, secret: string): boolean {
  if (!value) return false;
  const [expStr, mac] = value.split(".");
  const exp = Number(expStr);
  if (!mac || !Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = createHmac("sha256", secret).update(`${sessionId}.${exp}`).digest();
  const given = Buffer.from(mac, "base64url");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Signed login cookie for the Google Meet page: "<email base64url>.<expiresAt>.<hmac>". The HMAC covers
 * "user:<email>", which can never equal a meeting id, so a playback cookie never works here and vice versa.
 */
export function signUser(email: string, secret: string, ttlMs: number): string {
  return `${Buffer.from(email, "utf8").toString("base64url")}.${signAccess(`user:${email}`, secret, ttlMs)}`;
}

/** The email in a valid, unexpired login cookie. */
export function verifyUser(value: string | undefined, secret: string): string | undefined {
  const dot = value?.indexOf(".") ?? -1;
  if (!value || dot <= 0) return undefined;
  const email = Buffer.from(value.slice(0, dot), "base64url").toString("utf8");
  return verifyAccess(`user:${email}`, value.slice(dot + 1), secret) ? email : undefined;
}
