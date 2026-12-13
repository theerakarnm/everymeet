import type { Manifest } from "../storage/manifest.js";
import { keys } from "../storage/keys.js";
import { deleteObject, putText } from "../storage/r2.js";
import { logger } from "../util/log.js";
import { sleep } from "../util/time.js";

const log = logger("api");

/** The owner index of an API recording could not be written; nothing was started. */
export class StorageUnavailable extends Error {}

const OWNER_INDEX_TRIES = 3;
/** Wait after the first and the second failed owner list write. */
const OWNER_INDEX_BACKOFF_MS = [250, 1_000];

/** Retried with a short backoff because a start that cannot be listed is refused; returns the key written. */
export async function writeOwnerIndex(client: string, ownerId: string, m: Pick<Manifest, "id" | "startedAt">): Promise<string> {
  const key = keys.ownerIndex(client, ownerId, m.startedAt, m.id);
  for (let attempt = 1; ; attempt++) {
    try {
      await putText(key, "", "text/plain");
      return key;
    } catch (err) {
      if (attempt === OWNER_INDEX_TRIES) throw new StorageUnavailable("the owner list could not be written", { cause: err });
      log.warn(`owner list write for ${m.id} failed (attempt ${attempt}), retrying`, err);
      await sleep(OWNER_INDEX_BACKOFF_MS[attempt - 1]!);
    }
  }
}

/** Best effort: the start's own error must reach the caller, and the list and /usage skip a leftover entry anyway. */
export async function forgetOwnerIndex(key: string): Promise<void> {
  try {
    await deleteObject(key);
  } catch (err) {
    log.warn(`could not delete the owner list entry ${key} of a start that failed`, err);
  }
}
