import { test } from "node:test";
import assert from "node:assert/strict";
import { sumUsage, usageTimes, usageView, type CountedRecording, type RecordingUsage } from "./usage.js";

test("the usage view rounds costs to 6 and seconds to 3 decimals, and says null for what is not known yet", () => {
  const view = usageView({
    recordedSeconds: 1200.123456,
    transcription: { calls: 3, audioSeconds: 301.98765, costUsd: 0.1234567891 },
    summary: { calls: 2, inputTokens: 900, outputTokens: 120, costUsd: 0.0000004 },
  });
  assert.deepEqual(view, {
    recordedSeconds: 1200.123,
    speechSeconds: null,
    participants: null,
    storageBytes: null,
    transcription: { calls: 3, audioSeconds: 301.988, costUsd: 0.123457 },
    summary: { calls: 2, inputTokens: 900, outputTokens: 120, costUsd: 0 },
    totalCostUsd: 0.123457,
  });
});

test("the usage view shows the most people in the call besides the bot once the recorder reported it", () => {
  const spend = { transcription: { calls: 0, audioSeconds: 0, costUsd: 0 }, summary: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  assert.equal(usageView({ ...spend, participants: 4 })!.participants, 4);
  assert.equal(usageView({ ...spend, participants: 0 })!.participants, 0, "nobody joined, which is not unknown");
  assert.deepEqual(usageTimes({ ...spend, recordedSeconds: 20, participants: 4 }), { recordedSeconds: 20, participants: 4 });
});

test("a recording from before usage was metered has no usage, in the view and in the ended webhook", () => {
  assert.equal(usageView(undefined), null);
  assert.equal(usageTimes(undefined), null);
});

test("the time fields leave out the recorder time until the recorder reported it", () => {
  const spend = { transcription: { calls: 1, audioSeconds: 5, costUsd: 0.5 }, summary: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  assert.deepEqual(usageTimes({ ...spend, recordedSeconds: 20, recorderSeconds: 95 }), { recordedSeconds: 20, participants: null, recorderSeconds: 95 });
  assert.deepEqual(usageTimes(spend), { recordedSeconds: null, participants: null });
});

const usage = (o: { recorded: number; speech: number; bytes: number; stt: number | null; summary: number | null }): RecordingUsage => ({
  recordedSeconds: o.recorded,
  speechSeconds: o.speech,
  participants: null,
  recorderSeconds: o.recorded + 60,
  storageBytes: o.bytes,
  transcription: { calls: 1, audioSeconds: o.speech, costUsd: o.stt },
  summary: { calls: 2, inputTokens: 1000, outputTokens: 100, costUsd: o.summary },
  totalCostUsd: o.stt === null || o.summary === null ? null : o.stt + o.summary,
});
const DEC = { from: Date.UTC(2026, 11, 1), to: Date.UTC(2027, 0, 1) };

test("usage totals add the final recordings that ended in the window and count the ones with unknown cost", () => {
  const recordings: CountedRecording[] = [
    { state: "done", endedAt: "2026-12-01T00:00:00.000Z", usage: usage({ recorded: 1800, speech: 1500.5, bytes: 1_000, stt: 0.25, summary: 0.125 }) },
    { state: "failed", endedAt: "2026-12-15T10:00:00.000Z", usage: usage({ recorded: 900, speech: 0, bytes: 200, stt: 0.5, summary: null }) },
    { state: "done", endedAt: "2026-12-31T23:59:59.999Z", usage: null },
    { state: "done", endedAt: "2027-01-01T00:00:00.000Z", usage: usage({ recorded: 60, speech: 1, bytes: 1, stt: 1, summary: 1 }) },
    { state: "done", endedAt: "2026-11-30T23:59:59.999Z", usage: usage({ recorded: 60, speech: 1, bytes: 1, stt: 1, summary: 1 }) },
    { state: "processing", endedAt: "2026-12-10T00:00:00.000Z", usage: usage({ recorded: 60, speech: 1, bytes: 1, stt: 1, summary: 1 }) },
    { state: "recording", usage: usage({ recorded: 60, speech: 1, bytes: 1, stt: 1, summary: 1 }) },
  ];
  assert.deepEqual(sumUsage(recordings, DEC), {
    count: 3,
    recordedSeconds: 2700,
    minutes: 45,
    hours: 0.75,
    speechSeconds: 1500.5,
    storageBytes: 1_200,
    knownCostUsd: 0.375,
    unknownCostCount: 2,
    transcriptionCostUsd: 0.75,
    summaryCostUsd: 0.125,
  });
});

test("no recordings in the window sum to zero, not unknown", () => {
  assert.deepEqual(sumUsage([], DEC), {
    count: 0, recordedSeconds: 0, minutes: 0, hours: 0, speechSeconds: 0, storageBytes: 0,
    knownCostUsd: 0, unknownCostCount: 0, transcriptionCostUsd: 0, summaryCostUsd: 0,
  });
});
