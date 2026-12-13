import { createHash } from "node:crypto";
import { z } from "zod";
import { keys } from "../storage/keys.js";
import { logger } from "../util/log.js";

const log = logger("api");

/** A start with the same key and body within this time answers with the recording of the first one. */
export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;
/** A start writes its manifest well within this (storage writes plus a 20 s recorder or voice join timeout); an older claim without one never ran. */
export const STALE_CLAIM_MS = 5 * 60_000;
const KEY_RE = /^[\x20-\x7E]{1,255}$/;

/** What is stored for one key: no key text, no body, nothing personal. */
const claimSchema = z.object({ bodyHash: z.string(), recordingId: z.string(), createdAt: z.number() });
type Claim = z.infer<typeof claimSchema>;

/** The storage calls a claim makes. */
export interface ClaimStorage {
  putText(key: string, body: string, contentType: string): Promise<void>;
  putTextIfAbsent(key: string, body: string, contentType: string): Promise<boolean>;
  getText(key: string): Promise<string | undefined>;
  deleteObject(key: string): Promise<void>;
}

export type ClaimOutcome =
  /** This start owns the key and goes ahead with its recording id. */
  | { kind: "claimed" }
  /** An earlier start with the same body owns the key. */
  | { kind: "replay"; recordingId: string; createdAt: number }
  /** An earlier start with another body owns the key. */
  | { kind: "reused" };

export const validIdempotencyKey = (key: string): boolean => KEY_RE.test(key);

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** JSON with the keys of every object sorted, so the same body hashes the same in any key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const bodyHash = (parsedBody: unknown): string => sha256(canonicalJson(parsedBody));

/** Where the claim of `key` lives: under the client, so clients never share keys. */
export const claimKey = (client: string, key: string): string => keys.idempotency(client, sha256(key));

/** A stored claim that is not one breaks the key until it expires; an error, never a silent new start. */
function parseClaim(body: string): Claim {
  return claimSchema.parse(JSON.parse(body));
}

/**
 * Claims `storageKey` for a start with `recordingId`, or says what the start that holds it did. The write is
 * conditional, so of two starts at once only one claims; an expired claim is removed and claimed again.
 */
export function claimIdempotencyKey(store: ClaimStorage, storageKey: string, hash: string, recordingId: string, now: number): Promise<ClaimOutcome> {
  return withKeyLock(storageKey, () => claimLocked(store, storageKey, hash, recordingId, now));
}

const locks = new Map<string, Promise<unknown>>();

/** Runs `task` after earlier tasks of the same key; covers one process only, several engine instances would need a storage-level guard (conditional delete is not reliably available on S3-compatible stores). */
async function withKeyLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  try {
    return await run;
  } finally {
    // Delete the entry only when nobody queued behind this task.
    if (locks.get(key) === tail) locks.delete(key);
  }
}

async function claimLocked(store: ClaimStorage, storageKey: string, hash: string, recordingId: string, now: number): Promise<ClaimOutcome> {
  const claim: Claim = { bodyHash: hash, recordingId, createdAt: now };
  // Two rounds: the second follows an expired claim that was removed, or a claim deleted between write and read.
  for (let round = 0; round < 2; round++) {
    if (await store.putTextIfAbsent(storageKey, JSON.stringify(claim), "application/json")) return { kind: "claimed" };
    const body = await store.getText(storageKey);
    if (body === undefined) continue;
    const earlier = parseClaim(body);
    if (now - earlier.createdAt >= IDEMPOTENCY_TTL_MS) {
      await store.deleteObject(storageKey);
      continue;
    }
    return earlier.bodyHash === hash ? { kind: "replay", recordingId: earlier.recordingId, createdAt: earlier.createdAt } : { kind: "reused" };
  }
  throw new Error("the Idempotency-Key claim kept changing during the start");
}

/**
 * Makes the claim of a start that never ran name `recordingId`. The write is not conditional: the caller holds the
 * key in its process, which is enough while the engine runs as one process.
 */
export async function retakeIdempotencyKey(store: ClaimStorage, storageKey: string, hash: string, recordingId: string, now: number): Promise<void> {
  const claim: Claim = { bodyHash: hash, recordingId, createdAt: now };
  await store.putText(storageKey, JSON.stringify(claim), "application/json");
}

/** A start that failed gives its key back, so a retry starts again instead of replaying the failure. */
export async function releaseIdempotencyKey(store: ClaimStorage, storageKey: string): Promise<void> {
  try {
    await store.deleteObject(storageKey);
  } catch (err) {
    // The start's own error must reach the caller; the key then answers in_progress until the claim is stale.
    log.error("could not release the Idempotency-Key of a failed start", err);
  }
}
