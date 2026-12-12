import { SAMPLE_RATE } from "../config.js";
import type { Participant, Utterance } from "../storage/manifest.js";

/** Model spend of one processing run; a null cost or token count means at least one counted call reported none. */
export interface ProcessingUsage {
  transcription: { calls: number; audioSeconds: number; costUsd: number | null };
  summary: { calls: number; inputTokens: number | null; outputTokens: number | null; costUsd: number | null };
}

/** What one recording used: time, storage and model spend. Time fields are absent until known. */
export interface UsageCounters extends ProcessingUsage {
  recordedSeconds?: number;
  speechSeconds?: number;
  /** Wall time from the start request until the recorder reported the end. */
  recorderSeconds?: number;
  /** Google Meet: most people in the call at once besides the recorder bot, as the recorder reported it. Discord: distinct people recorded. */
  participants?: number;
  storageBytes?: number;
}

/** One model response received, as the provider reported it. */
export interface UsageMeter {
  onTranscription(call: { audioSeconds: number; costUsd?: number }): void;
  onSummary(call: { inputTokens?: number; outputTokens?: number; costUsd?: number }): void;
}

export const emptyProcessingUsage = (): ProcessingUsage => ({
  transcription: { calls: 0, audioSeconds: 0, costUsd: 0 },
  summary: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
});

/** Once any counted call lacked a cost the sum is unknown, so a bill never rests on a silent zero. */
export const addCost = (current: number | null, callCost: number | undefined): number | null =>
  current === null || callCost === undefined ? null : current + callCost;

/** Token counts follow the cost rule: one call without a count makes the sum unknown. */
export const addTokens = addCost;

export const totalCostUsd = (usage: ProcessingUsage): number | null =>
  usage.transcription.costUsd === null || usage.summary.costUsd === null
    ? null
    : usage.transcription.costUsd + usage.summary.costUsd;

/** A new processing run: model counters start at zero, what the recorder reported is kept. */
export const restartProcessingUsage = (previous: UsageCounters | undefined, recordedSeconds: number): UsageCounters => ({
  ...emptyProcessingUsage(),
  recorderSeconds: previous?.recorderSeconds,
  participants: previous?.participants,
  recordedSeconds,
});

/** A meter that adds every reported response to `usage`. */
export function meterInto(usage: ProcessingUsage): UsageMeter {
  return {
    onTranscription(call) {
      const t = usage.transcription;
      t.calls++;
      t.audioSeconds += call.audioSeconds;
      t.costUsd = addCost(t.costUsd, call.costUsd);
    },
    onSummary(call) {
      const s = usage.summary;
      s.calls++;
      s.inputTokens = addTokens(s.inputTokens, call.inputTokens);
      s.outputTokens = addTokens(s.outputTokens, call.outputTokens);
      s.costUsd = addCost(s.costUsd, call.costUsd);
    },
  };
}

/** Seconds in which anyone spoke; overlapping speech counts once. */
export function speechSecondsOf(utterances: readonly Utterance[]): number {
  const sorted = [...utterances].sort((a, b) => a.start - b.start);
  let samples = 0;
  let coveredUntil = -Infinity;
  for (const u of sorted) {
    const from = Math.max(u.start, coveredUntil);
    if (u.end > from) samples += u.end - from;
    coveredUntil = Math.max(coveredUntil, u.end);
  }
  return samples / SAMPLE_RATE;
}

/** Distinct people recorded in a Discord recording: everyone with captured audio (the bot skips other bots). */
export const recordedPeople = (participants: Readonly<Record<string, Participant>>): number =>
  Object.values(participants).filter((p) => p.utterances.length > 0 || p.segments.length > 0).length;

export interface StoredObject {
  key: string;
  size: number;
}

/** One page of objects under a prefix; pass the returned cursor to continue. */
export type ObjectLister = (prefix: string, limit: number, cursor?: string) => Promise<{ objects: StoredObject[]; cursor?: string }>;

/** Every object under `prefix`, paging through the listing. */
export async function listPrefix(list: ObjectLister, prefix: string, pageSize = 1000): Promise<StoredObject[]> {
  const objects: StoredObject[] = [];
  let cursor: string | undefined;
  do {
    const page = await list(prefix, pageSize, cursor);
    objects.push(...page.objects);
    cursor = page.cursor;
  } while (cursor);
  return objects;
}

export const totalBytes = (objects: readonly StoredObject[]): number => objects.reduce((sum, o) => sum + o.size, 0);

/** Total bytes stored under `prefix`, paging through the listing. */
export async function prefixBytes(list: ObjectLister, prefix: string, pageSize = 1000): Promise<number> {
  return totalBytes(await listPrefix(list, prefix, pageSize));
}
