import type { StoredObject } from "../pipeline/usage.js";

/** One file of a finished recording, as the API and minutes.ready list it; never a link. */
export interface Artifact {
  /** The key under meetings/<id>/, e.g. meeting.mp3 or tracks/<userId>.ogg. */
  name: string;
  contentType: string;
  bytes: number;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  "meeting.mp3": "audio/mpeg",
  "transcript.txt": "text/plain; charset=utf-8",
  "transcript.json": "application/json",
  "summary-full.md": "text/markdown; charset=utf-8",
  "summary-short.md": "text/markdown; charset=utf-8",
};

/** Known names only, so the manifest, the crash-backup segments and the debug screenshots are never listed. */
const contentTypeOf = (name: string): string | undefined =>
  CONTENT_TYPES[name] ?? (/^tracks\/[^/]+\.ogg$/.test(name) ? "audio/ogg" : undefined);

/** The artifacts among `objects`, a listing of the recording's `prefix`, in listing order. */
export function artifactsOf(prefix: string, objects: readonly StoredObject[]): Artifact[] {
  return objects.flatMap(({ key, size }) => {
    const name = key.slice(prefix.length);
    const contentType = contentTypeOf(name);
    return contentType ? [{ name, contentType, bytes: size }] : [];
  });
}
