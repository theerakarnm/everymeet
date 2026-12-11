import { test } from "node:test";
import assert from "node:assert/strict";
import { SAMPLE_RATE } from "../config.js";
import { addCost, emptyProcessingUsage, meterInto, prefixBytes, speechSecondsOf, totalCostUsd, type StoredObject } from "./usage.js";

const sec = (s: number) => Math.round(s * SAMPLE_RATE);

test("a summed cost stays a number while every call reports one and becomes unknown for good after one that does not", () => {
  assert.equal(addCost(0, 0.25), 0.25);
  assert.equal(addCost(0.25, 0.125), 0.375);
  assert.equal(addCost(0.375, undefined), null);
  assert.equal(addCost(null, 0.5), null);
});

test("no model calls cost zero, not unknown", () => {
  assert.equal(totalCostUsd(emptyProcessingUsage()), 0);
});

test("the total cost is the sum of both parts, and unknown when either part is unknown", () => {
  const usage = emptyProcessingUsage();
  const meter = meterInto(usage);
  meter.onTranscription({ audioSeconds: 6.5, costUsd: 0.25 });
  meter.onSummary({ inputTokens: 1000, outputTokens: 200, costUsd: 0.125 });
  meter.onSummary({ inputTokens: 300, outputTokens: 50, costUsd: 0.0625 });
  assert.deepEqual(usage, {
    transcription: { calls: 1, audioSeconds: 6.5, costUsd: 0.25 },
    summary: { calls: 2, inputTokens: 1300, outputTokens: 250, costUsd: 0.1875 },
  });
  assert.equal(totalCostUsd(usage), 0.4375);
  meter.onTranscription({ audioSeconds: 1 });
  assert.equal(usage.transcription.costUsd, null);
  assert.equal(totalCostUsd(usage), null);
});

test("a summary answer without a token count makes that sum unknown for good, like a missing cost", () => {
  const usage = emptyProcessingUsage();
  const meter = meterInto(usage);
  meter.onSummary({ inputTokens: 1000, outputTokens: 200, costUsd: 0.125 });
  meter.onSummary({ outputTokens: 50, costUsd: 0.0625 });
  meter.onSummary({ inputTokens: 300, outputTokens: 50, costUsd: 0.0625 });
  assert.deepEqual(usage.summary, { calls: 3, inputTokens: null, outputTokens: 300, costUsd: 0.25 });
});

test("speech seconds count overlapping and touching speech once", () => {
  assert.equal(speechSecondsOf([]), 0);
  assert.equal(
    speechSecondsOf([
      { start: sec(10), end: sec(12) },
      { start: sec(1), end: sec(4) },
      { start: sec(3), end: sec(5) }, // overlaps the one before
      { start: sec(2), end: sec(3) }, // inside another
      { start: sec(12), end: sec(13) }, // touches the one before
    ]),
    7,
  );
});

test("stored bytes add up every page of objects under the prefix", async () => {
  const bucket: StoredObject[] = [
    { key: "meetings/a/0", size: 100 },
    { key: "meetings/a/1", size: 2_000 },
    { key: "meetings/a/2", size: 30_000 },
    { key: "meetings/a/3", size: 400_000 },
    { key: "meetings/a/4", size: 5_000_000 },
    { key: "meetings/b/0", size: 7 },
  ];
  const list = async (prefix: string, limit: number, cursor?: string) => {
    const all = bucket.filter((o) => o.key.startsWith(prefix));
    const from = Number(cursor ?? 0);
    return { objects: all.slice(from, from + limit), cursor: from + limit < all.length ? String(from + limit) : undefined };
  };
  assert.equal(await prefixBytes(list, "meetings/a/", 2), 5_432_100);
  assert.equal(await prefixBytes(list, "meetings/none/"), 0);
});
