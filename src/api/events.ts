import { MEET_PARTICIPANT_ID, type RecordingState } from "../meet/protocol.js";
import type { Artifact } from "../storage/artifacts.js";
import { apiOwnerOf, type Manifest } from "../storage/manifest.js";
import type { UsageCounters } from "../pipeline/usage.js";
import { logger } from "../util/log.js";
import { enqueueWebhook } from "./outbox.js";
import { usageTimes, usageView, type RecordingTimes, type RecordingUsage } from "./usage.js";

const log = logger("webhooks");

export type WebhookType = "recording.started" | "recording.notice_failed" | "recording.ended" | "recording.failed" | "minutes.ready" | "recording.deleted";
export type ApiState = "starting" | "joining" | "waiting" | "recording" | "processing" | "done" | "failed";

/** A recording as the API and webhooks show it. */
export interface RecordingView {
  id: string;
  client: string;
  ownerId: string;
  metadata: Record<string, string>;
  state: ApiState;
  stopping: boolean;
  platform: "meet" | "discord";
  /** Google Meet only. */
  meetCode?: string;
  /** Discord only: the server and the voice channel. */
  guildId?: string;
  channelId?: string;
  title: string;
  /** ISO time: when the start was asked, then (once audio capture began) when capture started. */
  startedAt: string;
  endedAt?: string;
  endCode?: string;
  endReason?: string;
  durationSeconds?: number;
  summaryShort?: string;
  error?: string;
  /** Null on recordings from before usage was metered. */
  usage: RecordingUsage | null;
}

const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

function stateOf(m: Manifest, live?: { state: RecordingState }): ApiState {
  if (m.status !== "recording") return m.status;
  if (live) return live.state === "ended" ? "processing" : live.state;
  // A Discord recording is saved only once the bot is in the channel.
  return !m.meet || m.participants[MEET_PARTICIPANT_ID] ? "recording" : "starting";
}

/** The fields that tell where a recording was made. */
function placeOf(m: Manifest): Pick<RecordingView, "platform" | "meetCode" | "guildId" | "channelId" | "title"> {
  if (m.meet) return { platform: "meet", meetCode: m.meet.code, title: m.meet.title };
  return { platform: "discord", guildId: m.guildId, channelId: m.voiceChannelId, title: m.title ?? m.voiceChannelName };
}

/**
 * The one shape of a recording for API answers and webhook bodies, built field by field: never the transcript,
 * the full summary, audio links, or what older manifests still hold (a PIN hash, recipient addresses).
 */
export function recordingView(m: Manifest, live?: { state: RecordingState; stopping: boolean }, summaryShort?: string): RecordingView {
  const api = apiOwnerOf(m);
  if (!api) throw new Error(`${m.id} is not an API recording`);
  // A Discord recording captures from its start; a Meet one once the bot is in the call.
  const captured = !m.meet || !!m.participants[MEET_PARTICIPANT_ID];
  return {
    id: m.id,
    client: api.client,
    ownerId: api.ownerId,
    metadata: api.metadata,
    state: stateOf(m, live),
    stopping: live?.stopping ?? false,
    ...placeOf(m),
    startedAt: iso(m.startedAt)!,
    endedAt: iso(m.endedAt),
    endCode: m.endCode,
    endReason: m.endReason,
    durationSeconds: captured && m.endedAt !== undefined ? Math.round((m.endedAt - m.startedAt) / 1000) : undefined,
    summaryShort,
    error: m.status === "failed" ? m.error : undefined,
    usage: usageView(m.usage),
  };
}

/** One webhook to send, with what its type adds to the Recording. */
export type WebhookEvent =
  | { type: "recording.started" | "recording.notice_failed" | "recording.ended" | "recording.failed" }
  | { type: "minutes.ready"; summaryShort: string; artifacts: readonly Artifact[] }
  | { type: "recording.deleted"; deletedAt: number };

type RecordingEvent = Exclude<WebhookEvent, { type: "recording.deleted" }>;

/** What each webhook about a kept recording tells about usage: the model spend only once it is final. */
const WEBHOOK_USAGE: Record<RecordingEvent["type"], (u: UsageCounters | undefined) => RecordingUsage | RecordingTimes | null> = {
  "recording.started": () => null,
  "recording.notice_failed": () => null,
  "recording.ended": usageTimes,
  "recording.failed": usageView,
  "minutes.ready": usageView,
};

function recordingData(m: Manifest, e: RecordingEvent): object {
  const usage = WEBHOOK_USAGE[e.type](m.usage);
  if (e.type !== "minutes.ready") return { ...recordingView(m), usage };
  return { ...recordingView(m, undefined, e.summaryShort), usage, artifacts: e.artifacts };
}

/** Queues a webhook for an API recording that has a webhook URL; other recordings are ignored. Never throws. */
export function emitWebhook(m: Manifest, e: WebhookEvent): void {
  const api = apiOwnerOf(m);
  if (!api?.webhookUrl) return;
  try {
    // A deleted recording is told by id alone: nothing that the delete was meant to remove.
    const data = e.type === "recording.deleted" ? { id: m.id, ownerId: api.ownerId, deletedAt: iso(e.deletedAt) } : recordingData(m, e);
    enqueueWebhook(api.webhookUrl, e.type, data);
  } catch (err) {
    log.error(`could not queue webhook ${e.type} for ${m.id}`, err);
  }
}
