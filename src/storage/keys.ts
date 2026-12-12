/**
 * R2 object keys. Kept free of imports so the meet-recorder Worker (meet/worker) can bundle it too.
 */
export const keys = {
  /** Every object of one recording sits under this prefix. */
  meetingPrefix: (id: string) => `meetings/${id}/`,
  manifest: (id: string) => `meetings/${id}/manifest.json`,
  segment: (id: string, userId: string, index: number) =>
    `meetings/${id}/segments/${userId}/${String(index).padStart(4, "0")}.flac`,
  track: (id: string, userId: string) => `meetings/${id}/tracks/${userId}.ogg`,
  mixed: (id: string) => `meetings/${id}/meeting.mp3`,
  transcript: (id: string) => `meetings/${id}/transcript.txt`,
  summaryFull: (id: string) => `meetings/${id}/summary-full.md`,
  summaryShort: (id: string) => `meetings/${id}/summary-short.md`,
  /** Screenshot the Google Meet recorder saves when it cannot join. */
  debug: (id: string, name: string) => `meetings/${id}/debug/${name}`,
  /** Empty marker that lists an API recording under its owner; the inverted start time sorts newest first. */
  ownerIndex: (client: string, ownerId: string, startedAt: number, id: string) =>
    `api/${client}/${ownerId}/${String(9_999_999_999_999 - startedAt).padStart(13, "0")}-${id}`,
  ownerPrefix: (client: string, ownerId: string) => `api/${client}/${ownerId}/`,
  /** The start time and recording id back out of an ownerIndex key. */
  ownerIndexEntry: (key: string) => {
    const name = key.slice(key.lastIndexOf("/") + 1);
    return { startedAt: 9_999_999_999_999 - Number(name.slice(0, 13)), id: name.slice(14) };
  },
};
