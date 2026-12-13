/**
 * Contract between the bot (VPS), the meet-recorder Worker (meet/worker) and the recorder
 * container (meet/bot). Types and constants only: all three bundle this file, so it imports nothing.
 */

/** Participant id of the single mixed Google Meet track, also its R2 segment folder. */
export const MEET_PARTICIPANT_ID = "meet";

/** Host the container calls; interceptOutboundHttp routes it to the recording's Durable Object. */
export const CALLBACK_HOST = "meet-recorder.internal";

export type RecordingState = "starting" | "joining" | "waiting" | "recording" | "ended";

export type EndReason =
  | "stopped" // someone pressed stop on the web page
  | "alone" // only the bot left in the call
  | "removed" // a host removed the bot
  | "meeting_ended" // the call ended or its UI disappeared
  | "max_duration"
  | "not_admitted" // nobody let the bot in before the admit timeout
  | "denied" // the host or Meet refused the join
  | "auth_expired" // the bot account session is no longer signed in
  | "join_failed" // the Meet page did not show a join button
  | "container_lost" // the recorder stopped reporting
  | "crashed"; // the recorder hit an unexpected error

/** What the bot sends to start a recording; the Worker passes it to the container's stdin unchanged. */
export interface RecordingJob {
  meetUrl: string;
  /** Playwright storageState JSON of the signed-in bot account; never stored on Cloudflare. */
  authState?: string;
  sampleRate: number;
  segmentSamples: number;
  /** How long the bot waits in the lobby to be let in, and then for anyone else to join the call. */
  admitTimeoutMs: number;
  aloneTimeoutMs: number;
  maxDurationMs: number;
  /** Posted in the Meet chat as an extra line after the default Thai/English notice; one line of at most CONSENT_MESSAGE_MAX characters. */
  consentMessage?: string;
}

export const CONSENT_MESSAGE_MAX = 500;

/** A character that shows in a chat: not whitespace, not a control or format character such as a zero-width space. */
export const VISIBLE_TEXT = /[^\s\p{Cc}\p{Cf}]/u;

/** A consent message the recorder accepts: one line of visible text; the API already turns line breaks into spaces. */
export function isConsentMessage(s: unknown): s is string {
  return typeof s === "string" && s.length <= CONSENT_MESSAGE_MAX && VISIBLE_TEXT.test(s) && !/[\u0000-\u001F\u007F]/.test(s);
}

export interface SegmentInfo {
  index: number;
  samples: number;
}

export interface RecordingEnd {
  reason: EndReason;
  detail?: string;
  /** The bot clicked "Leave call" and saw that it left (true when it was never in the call). */
  leftCleanly: boolean;
}

export interface RecordingStatus {
  state: RecordingState;
  /** Epoch ms when audio capture started; the meeting timeline starts here. */
  captureStartedAt?: number;
  consentPosted?: boolean;
  /** Segments stored in R2, sorted by index. */
  segments: SegmentInfo[];
  end?: RecordingEnd;
  /** Most people in the call at once besides the recorder bot; absent until a count was read, and from older recorders. */
  participants?: number;
}

/** Reports the container sends to its Durable Object. */
export type RunnerEvent =
  | { type: "joining" }
  | { type: "waiting" }
  | { type: "recording"; captureStartedAt: number; consentPosted: boolean }
  | { type: "heartbeat"; participants?: number }
  | ({ type: "ended" } & RecordingEnd);

export interface EventReply {
  /** True once someone asked to stop; the container leaves the call. */
  stop: boolean;
}
