/**
 * R2 object keys. Kept free of imports so the meet-recorder Worker (meet/worker) can bundle it too.
 */

/** 13 digits that sort a later time first. */
const newestFirst = (ms: number) => String(9_999_999_999_999 - ms).padStart(13, "0");
/** The time and id back out of a key whose last part is newestFirst(time), "-", and the id. */
const timeAndId = (key: string, suffix = "") => {
  const name = key.slice(key.lastIndexOf("/") + 1, key.length - suffix.length);
  return { at: 9_999_999_999_999 - Number(name.slice(0, 13)), id: name.slice(14) };
};

export const keys = {
  /** Every object of one recording sits under this prefix. */
  meetingPrefix: (id: string) => `meetings/${id}/`,
  manifest: (id: string) => `meetings/${id}/manifest.json`,
  segment: (id: string, userId: string, index: number) =>
    `meetings/${id}/segments/${userId}/${String(index).padStart(4, "0")}.flac`,
  track: (id: string, userId: string) => `meetings/${id}/tracks/${userId}.ogg`,
  mixed: (id: string) => `meetings/${id}/meeting.mp3`,
  transcript: (id: string) => `meetings/${id}/transcript.txt`,
  transcriptJson: (id: string) => `meetings/${id}/transcript.json`,
  summaryFull: (id: string) => `meetings/${id}/summary-full.md`,
  summaryShort: (id: string) => `meetings/${id}/summary-short.md`,
  /** Screenshot the Google Meet recorder saves when it cannot join. */
  debug: (id: string, name: string) => `meetings/${id}/debug/${name}`,
  /** Empty marker that lists an API recording under its owner; the inverted start time sorts newest first. */
  ownerIndex: (client: string, ownerId: string, startedAt: number, id: string) => `api/${client}/${ownerId}/${newestFirst(startedAt)}-${id}`,
  ownerPrefix: (client: string, ownerId: string) => `api/${client}/${ownerId}/`,
  /** The start time and recording id back out of an ownerIndex key. */
  ownerIndexEntry: (key: string) => {
    const { at, id } = timeAndId(key);
    return { startedAt: at, id };
  },
  /**
   * Usage numbers of a deleted API recording, so /usage totals do not change; newest end first.
   * Outside meetings/<id>/ (a delete leaves nothing there) and outside api/ (the owner list never shows it).
   */
  usageTombstone: (client: string, ownerId: string, endedAt: number, id: string) =>
    `usage-tombstones/${client}/${ownerId}/${newestFirst(endedAt)}-${id}.json`,
  usageTombstonePrefix: (client: string, ownerId: string) => `usage-tombstones/${client}/${ownerId}/`,
  /** What a start with an Idempotency-Key did, under the SHA-256 of the key (never the key itself). */
  idempotency: (client: string, keyHash: string) => `idempotency/${client}/${keyHash}.json`,
  /** The end time and recording id back out of a usageTombstone key. */
  usageTombstoneEntry: (key: string) => {
    const { at, id } = timeAndId(key, ".json");
    return { endedAt: at, id };
  },
};
