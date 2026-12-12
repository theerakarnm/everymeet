import { z } from "zod";
import { totalCostUsd, type UsageCounters } from "../pipeline/usage.js";

/** What one recording used, as the API shows it; null means not known (yet). Costs come only from OpenRouter. */
const recordingUsageSchema = z.object({
  recordedSeconds: z.number().nullable(),
  speechSeconds: z.number().nullable(),
  /** Most people in the call at once besides the recorder bot; null when the recorder did not report it. */
  participants: z.number().nullable(),
  /** Absent until the recorder reported the end. */
  recorderSeconds: z.number().optional(),
  storageBytes: z.number().nullable(),
  transcription: z.object({ calls: z.number(), audioSeconds: z.number(), costUsd: z.number().nullable() }),
  summary: z.object({ calls: z.number(), inputTokens: z.number().nullable(), outputTokens: z.number().nullable(), costUsd: z.number().nullable() }),
  totalCostUsd: z.number().nullable(),
});
export type RecordingUsage = z.infer<typeof recordingUsageSchema>;

/** The time fields alone, for recording.ended: the model spend is not final before processing. */
export type RecordingTimes = Pick<RecordingUsage, "recordedSeconds" | "participants" | "recorderSeconds">;

const rounded = (value: number, digits: number) => Number(value.toFixed(digits));
const seconds = (value: number | undefined) => (value === undefined ? null : rounded(value, 3));
const usd = (value: number | null) => (value === null ? null : rounded(value, 6));

const recorderSeconds = (u: UsageCounters) => (u.recorderSeconds === undefined ? {} : { recorderSeconds: rounded(u.recorderSeconds, 3) });

/** Null for a manifest written before usage was metered. */
export function usageTimes(u: UsageCounters | undefined): RecordingTimes | null {
  if (!u) return null;
  return { recordedSeconds: seconds(u.recordedSeconds), participants: u.participants ?? null, ...recorderSeconds(u) };
}

/** Null for a manifest written before usage was metered; costs are rounded here only, the manifest keeps raw sums. */
export function usageView(u: UsageCounters | undefined): RecordingUsage | null {
  if (!u) return null;
  const { transcription: t, summary: s } = u;
  return {
    recordedSeconds: seconds(u.recordedSeconds),
    speechSeconds: seconds(u.speechSeconds),
    participants: u.participants ?? null,
    ...recorderSeconds(u),
    storageBytes: u.storageBytes ?? null,
    transcription: { calls: t.calls, audioSeconds: rounded(t.audioSeconds, 3), costUsd: usd(t.costUsd) },
    summary: { calls: s.calls, inputTokens: s.inputTokens, outputTokens: s.outputTokens, costUsd: usd(s.costUsd) },
    totalCostUsd: usd(totalCostUsd(u)),
  };
}

/** A half-open time range in epoch ms: from <= t < to. */
export interface UsageWindow {
  from: number;
  to: number;
}

/** The fields of a Recording that the usage sum reads. */
export interface CountedRecording {
  state: string;
  endedAt?: string;
  usage: RecordingUsage | null;
}

/** What /usage keeps of a deleted recording: when it ended and what it used; no title, metadata or delivery. */
export const usageTombstoneSchema = z.object({
  id: z.string(),
  state: z.string(),
  endedAt: z.iso.datetime({ offset: true }),
  usage: recordingUsageSchema.nullable(),
});
export type UsageTombstone = z.infer<typeof usageTombstoneSchema>;

export interface UsageTotals {
  count: number;
  recordedSeconds: number;
  minutes: number;
  hours: number;
  speechSeconds: number;
  storageBytes: number;
  /** Sum over the recordings whose total cost is known. */
  knownCostUsd: number;
  unknownCostCount: number;
  transcriptionCostUsd: number;
  summaryCostUsd: number;
}

/** Only a final recording counts: one still recording or processing would change its numbers later. */
const countsIn = (r: CountedRecording, w: UsageWindow): boolean => {
  if (r.state !== "done" && r.state !== "failed") return false;
  const endedAt = r.endedAt === undefined ? NaN : Date.parse(r.endedAt);
  return endedAt >= w.from && endedAt < w.to;
};

/** Totals of the final recordings that ended in `w`; an unknown value adds nothing, and unknown costs are counted. */
export function sumUsage(recordings: readonly CountedRecording[], w: UsageWindow): UsageTotals {
  const counted = recordings.filter((r) => countsIn(r, w));
  const sum = (pick: (u: RecordingUsage) => number | null) => counted.reduce((total, r) => total + (r.usage ? (pick(r.usage) ?? 0) : 0), 0);
  const recordedSeconds = sum((u) => u.recordedSeconds);
  return {
    count: counted.length,
    recordedSeconds: rounded(recordedSeconds, 3),
    minutes: rounded(recordedSeconds / 60, 4),
    hours: rounded(recordedSeconds / 3600, 4),
    speechSeconds: rounded(sum((u) => u.speechSeconds), 3),
    storageBytes: sum((u) => u.storageBytes),
    knownCostUsd: rounded(sum((u) => u.totalCostUsd), 6),
    unknownCostCount: counted.filter((r) => (r.usage?.totalCostUsd ?? null) === null).length,
    transcriptionCostUsd: rounded(sum((u) => u.transcription.costUsd), 6),
    summaryCostUsd: rounded(sum((u) => u.summary.costUsd), 6),
  };
}
