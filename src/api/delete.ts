import { rmSync } from "node:fs";
import { listPrefix, type ObjectLister } from "../pipeline/usage.js";
import { keys } from "../storage/keys.js";
import { meetingDir, type ApiOwner, type MeetManifest } from "../storage/manifest.js";
import { pLimit } from "../util/limit.js";
import { forgetManifest } from "../web/manifest-cache.js";
import { emitWebhook } from "./events.js";
import { usageView, type UsageTombstone } from "./usage.js";

/** The storage calls a delete makes. */
export interface RecordingStorage {
  listObjects: ObjectLister;
  deleteObject(key: string): Promise<void>;
  putText(key: string, body: string, contentType?: string): Promise<void>;
}

/** The numbers /usage keeps; storageBytes is the manifest's, so a retried delete writes the same body. */
const tombstoneOf = (m: Pick<MeetManifest, "id" | "status" | "usage">, endedAt: number): UsageTombstone => ({
  id: m.id,
  state: m.status,
  endedAt: new Date(endedAt).toISOString(),
  usage: usageView(m.usage),
});

/**
 * Deletes every stored object of a final API recording, keeping only its usage numbers for /usage totals.
 * The manifest goes last, so a failure anywhere leaves a recording that a retry finds and deletes again.
 */
export async function deleteRecording(store: RecordingStorage, m: MeetManifest, owner: ApiOwner, deletedAt: number): Promise<void> {
  // Without an end it never counted in /usage, so there is nothing to keep.
  if (m.endedAt !== undefined) {
    const key = keys.usageTombstone(owner.client, owner.ownerId, m.endedAt, m.id);
    await store.putText(key, JSON.stringify(tombstoneOf(m, m.endedAt)), "application/json");
  }
  const manifestKey = keys.manifest(m.id);
  const objects = await listPrefix(store.listObjects, keys.meetingPrefix(m.id));
  const limit = pLimit(8);
  await Promise.all(objects.filter((o) => o.key !== manifestKey).map((o) => limit(() => store.deleteObject(o.key))));
  // The owner list entry holds the start request time; startedAt later became the capture start.
  await store.deleteObject(keys.ownerIndex(owner.client, owner.ownerId, m.requestedAt ?? m.startedAt, m.id));
  await store.deleteObject(manifestKey);
  rmSync(meetingDir(m.id), { recursive: true, force: true });
  forgetManifest(m.id);
  emitWebhook(m, { type: "recording.deleted", deletedAt });
}
