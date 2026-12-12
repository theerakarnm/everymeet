import { isRecordingId } from "../worker/http.js";

declare const checked: unique symbol;

/** A recording id that passed the recorder's id rule, so it is safe in a file path, container name, label and URL path. */
export type RecordingId = string & { readonly [checked]: true };

export const parseRecordingId = (raw: string): RecordingId | undefined =>
  // The one place a string becomes a RecordingId.
  isRecordingId(raw) ? (raw as RecordingId) : undefined;
