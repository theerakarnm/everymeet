import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, fakeMeetRecorder, flush, mockOpenRouter, mockR2, mockWebhooks, r2, r2Text, sentWebhooks } from "../test/setup.js";

mockR2();
mockWebhooks();
const worker = fakeMeetRecorder();
const recorderFetch = globalThis.fetch;

/** What each OpenRouter answer reports under `usage`; `failSummary` refuses every summary request. */
interface Billing {
  stt?: object;
  full?: object;
  short?: object;
  failSummary?: boolean;
}
const BILLED: Billing = {
  stt: { cost: 0.0123456789 },
  full: { prompt_tokens: 1000, completion_tokens: 200, cost: 0.125 },
  short: { prompt_tokens: 300, completion_tokens: 50, cost: 0.0625 },
};
let billing = BILLED;
const billedChat = (text: string, usage?: object) => Response.json({ choices: [{ message: { content: text } }], usage });
mockOpenRouter((call) => {
  if (call.path === "/audio/transcriptions") {
    return Response.json({ text: "", segments: [{ start: 0.3, end: 3, text: "สวัสดีครับ เริ่มประชุม" }], usage: billing.stt });
  }
  if (billing.failSummary) return new Response("bad request", { status: 400 });
  return call.body.max_tokens <= 2_000 ? billedChat("**ภาพรวม:** ทดสอบ", billing.short) : billedChat("# สรุปการประชุม\nทดสอบ", billing.full);
});
const openRouterFetch = globalThis.fetch;
globalThis.fetch = ((url: string, init?: RequestInit) =>
  (new URL(url).host === "meet-recorder.example.com" ? recorderFetch : openRouterFetch)(url, init)) as typeof fetch;
process.env.TRUST_PROXY = "true";
const { createApp } = await import("../web/server.js");
const { MeetSession } = await import("../meet/session.js");
const { processMeeting, recoverUnfinished } = await import("../pipeline/run.js");
const { deliverDue } = await import("./outbox.js");
const { keys } = await import("../storage/keys.js");
const { saveEverywhere } = await import("../storage/manifest.js");
const { newSessionId } = await import("../util/pin.js");
const { SAMPLE_RATE } = await import("../config.js");

const NOW = Date.UTC(2026, 10, 21, 3, 0, 0);
let processing: Promise<void> | undefined;
const app = createApp({ startMeet: (id, meet) => MeetSession.start(id, meet, (m) => { processing = processMeeting({} as any, m); }) });
const SERVICE = `Bearer ${"k".repeat(40)}`;
const OPS = `Bearer ${"o".repeat(40)}`;
const api = (path: string, auth = SERVICE) => app.request(`/api/v1${path}`, { headers: { authorization: auth, "x-forwarded-for": "10.8.0.1" } });
const view = async (id: string) => (await api(`/recordings/${id}`)).json();
const savedManifest = (id: string) => JSON.parse(r2Text(keys.manifest(id))!);

/** A 20 s FLAC segment with a 3 s tone at 1 s, as the recorder stores it. */
const segment = (() => {
  const raw = join(dataDir, "usage-flow.raw");
  const flac = join(dataDir, "usage-flow.flac");
  const pcm = Buffer.alloc(SAMPLE_RATE * 20 * 2);
  for (let i = 0; i < SAMPLE_RATE * 3; i++) {
    pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE)), (SAMPLE_RATE + i) * 2);
  }
  writeFileSync(raw, pcm);
  execFileSync("ffmpeg", ["-v", "error", "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "1", "-i", raw, "-c:a", "flac", flac]);
  return readFileSync(flac);
})();

/**
 * Starts a recording over the API; the recorder reports the end 5 s later, with the segment and 3 people besides the bot
 * unless `nothingRecorded`, whose status has no count like that of an older recorder.
 */
async function record(ownerId: string, o: { nothingRecorded?: boolean } = {}): Promise<string> {
  const started = await app.request("/api/v1/recordings", {
    method: "POST",
    headers: { authorization: SERVICE, "content-type": "application/json" },
    body: JSON.stringify({ meetUrl: "https://meet.google.com/abc-defg-hij", ownerId }),
  });
  assert.equal(started.status, 201);
  const { id } = await started.json();
  processing = undefined;
  if (o.nothingRecorded) {
    worker.recordings.get(id)!.status = { state: "ended", segments: [], end: { reason: "not_admitted", leftCleanly: true } };
  } else {
    r2.set(keys.segment(id, "meet", 0), segment);
    worker.recordings.get(id)!.status = {
      state: "ended", captureStartedAt: NOW + 60_000, consentPosted: true,
      segments: [{ index: 0, samples: SAMPLE_RATE * 20 }], end: { reason: "alone", leftCleanly: true }, participants: 3,
    };
  }
  mock.timers.tick(5_000);
  await flush(20);
  if (!o.nothingRecorded) {
    assert.ok(processing, "the end reached processing");
    await processing;
  }
  return id;
}

/** Delivers the queued webhooks and returns the bodies of those about `id`, by type. */
async function webhooksOf(id: string): Promise<Record<string, any>> {
  sentWebhooks.length = 0;
  await deliverDue();
  const bodies = sentWebhooks.map((w) => JSON.parse(w.body)).filter((b) => b.data.id === id);
  return Object.fromEntries(bodies.map((b) => [b.type, b.data]));
}

/** The usage of one billed run of the test recording; the manifest keeps the raw transcription cost 0.0123456789. */
const BILLED_USAGE = {
  recordedSeconds: 20,
  speechSeconds: 3.4,
  participants: 3,
  recorderSeconds: 5,
  transcription: { calls: 1, audioSeconds: 3.4, costUsd: 0.012346 },
  summary: { calls: 2, inputTokens: 1300, outputTokens: 250, costUsd: 0.1875 },
  totalCostUsd: 0.199846,
};

test("a processed recording shows its usage in the API and in minutes.ready; recording.ended carries only the time fields", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    billing = BILLED;
    const id = await record("team-1");
    const { usage } = await view(id);
    const { storageBytes, ...rest } = usage;
    assert.deepEqual(rest, BILLED_USAGE);
    assert.equal(storageBytes, savedManifest(id).usage.storageBytes);
    assert.ok(storageBytes > segment.length, `${storageBytes} counts the segment, the audio and the texts`);
    assert.equal(savedManifest(id).usage.transcription.costUsd, 0.0123456789, "the manifest keeps the raw cost");

    const hooks = await webhooksOf(id);
    assert.deepEqual(hooks["recording.ended"].usage, { recordedSeconds: 20, participants: 3, recorderSeconds: 5 });
    assert.deepEqual(hooks["minutes.ready"].usage, usage);
  } finally {
    mock.timers.reset();
  }
});

test("failed processing reports its spend in recording.failed, and a rerun after a crash replaces it and keeps what the recorder reported", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    billing = { ...BILLED, failSummary: true };
    const id = await record("team-1");
    const failed = (await webhooksOf(id))["recording.failed"];
    assert.equal(failed.state, "failed");
    assert.ok(failed.usage.storageBytes > segment.length, "a failed recording reports its stored bytes too");
    assert.deepEqual(failed.usage, {
      ...BILLED_USAGE,
      storageBytes: failed.usage.storageBytes,
      summary: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
      totalCostUsd: 0.012346,
    });

    // The engine died mid-processing: boot finds the manifest still processing and runs it again.
    billing = BILLED;
    const m = savedManifest(id);
    await saveEverywhere({ ...m, status: "processing" });
    await recoverUnfinished({} as any, "meet");
    const deadline = performance.now() + 20_000;
    while (savedManifest(id).status !== "done" && performance.now() < deadline) await flush();

    const { storageBytes, ...usage } = (await view(id)).usage;
    assert.deepEqual(usage, BILLED_USAGE);
    assert.ok(storageBytes > 0);
  } finally {
    mock.timers.reset();
  }
});

test("a recording where nothing was recorded reports its recorder time in recording.failed, and no count from the recorder stays null", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    const id = await record("team-1", { nothingRecorded: true });
    assert.deepEqual((await webhooksOf(id))["recording.failed"].usage, {
      recordedSeconds: null,
      speechSeconds: null,
      participants: null,
      recorderSeconds: 5,
      storageBytes: null,
      transcription: { calls: 0, audioSeconds: 0, costUsd: 0 },
      summary: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
      totalCostUsd: 0,
    });
  } finally {
    mock.timers.reset();
  }
});

test("an answer without a reported cost makes the cost unknown in the Recording, and /usage counts it as unknown", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    billing = { ...BILLED, full: { prompt_tokens: 1000, completion_tokens: 200 } };
    const id = await record("team-unknown");
    const { usage } = await view(id);
    assert.deepEqual(usage.summary, { calls: 2, inputTokens: 1300, outputTokens: 250, costUsd: null });
    assert.equal(usage.totalCostUsd, null);

    const totals = await (await api("/usage?ownerId=team-unknown&from=2026-11-21T03:00:00Z&to=2026-11-21T04:00:00Z")).json();
    assert.deepEqual(totals, {
      ownerId: "team-unknown",
      from: "2026-11-21T03:00:00.000Z",
      to: "2026-11-21T04:00:00.000Z",
      count: 1,
      recordedSeconds: 20,
      minutes: 0.3333,
      hours: 0.0056,
      speechSeconds: 3.4,
      storageBytes: usage.storageBytes,
      knownCostUsd: 0,
      unknownCostCount: 1,
      transcriptionCostUsd: 0.012346,
      summaryCostUsd: 0,
    });
  } finally {
    mock.timers.reset();
  }
});

test("/usage counts a recording where nothing was recorded and one whose processing failed, both as final", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    billing = { ...BILLED, failSummary: true };
    const processingFailed = await record("team-failed");
    const nothing = await record("team-failed", { nothingRecorded: true });
    assert.equal((await view(processingFailed)).state, "failed");
    assert.equal((await view(nothing)).state, "failed");
    assert.ok((await view(nothing)).endedAt && (await view(processingFailed)).endedAt, "both failed paths set endedAt");

    const totals = await (await api("/usage?ownerId=team-failed&from=2026-11-21T03:00:00Z&to=2026-11-21T04:00:00Z")).json();
    assert.equal(totals.count, 2);
    assert.equal(totals.recordedSeconds, 20, "only the processing-failed recording has audio");
    assert.equal(totals.transcriptionCostUsd, 0.012346);
    assert.equal(totals.unknownCostCount, 0);
  } finally {
    mock.timers.reset();
  }
});

const T = Date.UTC(2026, 11, 1);
const MIN = 60_000;
const spend = (stt: number, summary: number) => ({
  transcription: { calls: 15, audioSeconds: 1250, costUsd: stt },
  summary: { calls: 2, inputTokens: 20_000, outputTokens: 1_500, costUsd: summary },
});

/** Stores a finished API recording of `ownerId` as the engine leaves it, with its owner index entry. */
function seed(o: { client?: string; ownerId?: string; startedAt: number; endedAt?: number; status?: string; usage?: object }): string {
  const id = newSessionId();
  const client = o.client ?? "service";
  const ownerId = o.ownerId ?? "team-9";
  const m = {
    id, startedAt: o.startedAt, endedAt: o.endedAt, heartbeatAt: o.startedAt, status: o.status ?? "done", endCode: "alone",
    participants: { meet: { displayName: "เสียงรวมจาก Google Meet", utterances: [], segments: [0], uploaded: [0] } },
    meet: { url: "https://meet.google.com/abc-defg-hij", code: "abc-defg-hij", title: "Weekly", trigger: "api", api: { client, ownerId, metadata: {} } },
    usage: o.usage,
  };
  r2.set(keys.manifest(id), Buffer.from(JSON.stringify(m)));
  r2.set(keys.ownerIndex(client, ownerId, o.startedAt, id), Buffer.alloc(0));
  return id;
}

test("/usage sums the caller's final recordings of one owner that ended in the window", async () => {
  // Started before the window, ended in it.
  seed({ startedAt: T - 20 * MIN, endedAt: T + 10 * MIN, usage: { recordedSeconds: 1800, speechSeconds: 1200.5, recorderSeconds: 1900, storageBytes: 5_000_000, ...spend(0.3, 0.05) } });
  seed({ startedAt: T + 60 * MIN, endedAt: T + 70 * MIN, status: "failed", usage: { recordedSeconds: 600, speechSeconds: 0, recorderSeconds: 700, ...spend(0, 0) } });
  const old = seed({ startedAt: T + 90 * MIN, endedAt: T + 100 * MIN });
  seed({ startedAt: T - 2 * 24 * 60 * MIN, endedAt: T - 2 * 24 * 60 * MIN + 30 * MIN, usage: { recordedSeconds: 1800, ...spend(1, 1) } });
  seed({ startedAt: T + 120 * MIN, endedAt: T + 130 * MIN, status: "processing", usage: { recordedSeconds: 600, ...spend(1, 1) } });
  seed({ startedAt: T + 24 * 60 * MIN, endedAt: T + 24 * 60 * MIN + 30 * MIN, usage: { recordedSeconds: 1800, ...spend(1, 1) } });
  seed({ client: "ops", startedAt: T + 60 * MIN, endedAt: T + 70 * MIN, usage: { recordedSeconds: 600, ...spend(1, 1) } });

  const res = await api("/usage?ownerId=team-9&from=2026-12-01T00:00:00Z&to=2026-12-02T07:00:00%2B07:00");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ownerId: "team-9",
    from: "2026-12-01T00:00:00.000Z",
    to: "2026-12-02T00:00:00.000Z",
    count: 3,
    recordedSeconds: 2400,
    minutes: 40,
    hours: 0.6667,
    speechSeconds: 1200.5,
    storageBytes: 5_000_000,
    knownCostUsd: 0.35,
    unknownCostCount: 1,
    transcriptionCostUsd: 0.3,
    summaryCostUsd: 0.05,
  });

  const other = await (await api("/usage?ownerId=team-9&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z", OPS)).json();
  assert.equal(other.count, 1, "the other client sees only its own recording");

  // A recording from before usage was metered.
  assert.equal((await view(old)).usage, null);
  const listed = await (await api("/recordings?ownerId=team-9")).json();
  assert.equal(listed.items.find((r: { id: string }) => r.id === old).usage, null);
});

test("/usage skips a usage tombstone that is not JSON or has the wrong shape, logs its key and the bad path but no body, and sums the good one", async () => {
  const tombstone = (endedAt: number, body: string) => {
    const key = keys.usageTombstone("service", "team-tomb", endedAt, newSessionId());
    r2.set(key, Buffer.from(body));
    return key;
  };
  const usage = {
    recordedSeconds: 600, speechSeconds: 300, participants: null, storageBytes: 1000,
    transcription: { calls: 1, audioSeconds: 300, costUsd: 0.1 }, summary: { calls: 2, inputTokens: 10, outputTokens: 5, costUsd: 0.05 }, totalCostUsd: 0.15,
  };
  const body = (endedAt: number, u: object) => JSON.stringify({ id: newSessionId(), state: "done", endedAt: new Date(endedAt).toISOString(), usage: u });
  tombstone(T + 10 * MIN, body(T + 10 * MIN, usage));
  const notJson = tombstone(T + 20 * MIN, '{"id": "cut-off-body');
  const badShape = tombstone(T + 30 * MIN, body(T + 30 * MIN, { ...usage, recordedSeconds: "lots" }));

  const errors = mock.method(console, "error", () => {});
  try {
    const res = await api("/usage?ownerId=team-tomb&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z");
    assert.equal(res.status, 200);
    const totals = await res.json();
    assert.equal(totals.count, 1);
    assert.equal(totals.recordedSeconds, 600);
    assert.equal(totals.knownCostUsd, 0.15);
    const logged = errors.mock.calls.map((c) => c.arguments.join(" ")).join("\n");
    assert.ok(logged.includes("ERROR") && logged.includes(notJson), logged);
    assert.ok(logged.includes(badShape) && logged.includes("usage.recordedSeconds"), logged);
    assert.ok(!logged.includes("cut-off-body") && !logged.includes("lots"), "no tombstone body in the log");
  } finally {
    errors.mock.restore();
  }
});

test("/usage includes an end exactly at from, excludes one exactly at to, and finds a recording that started the longest possible time before from", async () => {
  const { LONGEST_MEET_MS } = await import("../meet/session.js");
  const at = (instant: number, startedAt = instant - 10 * MIN) => seed({ startedAt, endedAt: instant, usage: { recordedSeconds: 60, ...spend(0.1, 0.1) } });
  const from = T + 400 * 24 * 60 * MIN;
  const to = from + 60 * MIN;
  at(from);
  at(to);
  at(from + 5 * MIN, from - LONGEST_MEET_MS);
  at(from - 1, from - LONGEST_MEET_MS - 1);
  const res = await (await api(`/usage?ownerId=team-9&from=${new Date(from).toISOString()}&to=${new Date(to).toISOString()}`)).json();
  assert.equal(res.count, 2);
  assert.equal(res.recordedSeconds, 120);
});

test("/usage refuses a window that holds more recordings of the owner than it will read, and a shorter window works", async () => {
  const { MAX_USAGE_SCAN } = await import("./routes.js");
  const base = Date.UTC(2031, 0, 1);
  for (let i = 0; i <= MAX_USAGE_SCAN; i++) r2.set(keys.ownerIndex("service", "team-busy", base + i * 1000, newSessionId()), Buffer.alloc(0));
  const day = "from=2031-01-01T00:00:00Z&to=2031-01-02T00:00:00Z";
  const res = await api(`/usage?ownerId=team-busy&${day}`);
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error.code, "window_too_large");
  const short = await api("/usage?ownerId=team-busy&from=2031-02-01T00:00:00Z&to=2031-02-01T01:00:00Z");
  assert.equal(short.status, 200);
});

test("/usage refuses a missing owner, a bad or missing time, an empty or reversed window, more than 366 days, and a missing key", async () => {
  const codeOf = async (path: string, auth = SERVICE) => {
    const res = await api(path, auth);
    return [res.status, (await res.json()).error.code];
  };
  const window = "from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z";
  for (const path of [
    `/usage?${window}`,
    `/usage?ownerId=..&${window}`,
    "/usage?ownerId=team-9&to=2026-12-02T00:00:00Z",
    "/usage?ownerId=team-9&from=yesterday&to=2026-12-02T00:00:00Z",
    "/usage?ownerId=team-9&from=2026-12-01&to=2026-12-02T00:00:00Z",
    "/usage?ownerId=team-9&from=2026-12-01T00:00:00&to=2026-12-02T00:00:00Z",
    "/usage?ownerId=team-9&from=2026-12-02T00:00:00Z&to=2026-12-02T00:00:00Z",
    "/usage?ownerId=team-9&from=2026-12-03T00:00:00Z&to=2026-12-02T00:00:00Z",
    "/usage?ownerId=team-9&from=2025-12-01T00:00:00Z&to=2026-12-02T00:00:01Z",
  ]) {
    assert.deepEqual(await codeOf(path), [400, "invalid_request"], path);
  }
  assert.equal((await api("/usage?ownerId=team-9&from=2025-12-01T00:00:00Z&to=2026-12-02T00:00:00Z")).status, 200, "366 days is allowed");
  assert.deepEqual(
    await codeOf("/usage?ownerId=team-9&from=2026-12-01T00:00:00Z&to=2026-12-02T07:00:00+07:00"),
    [400, "invalid_request"],
    "a raw + reads as a space; it must be sent as %2B",
  );
  assert.deepEqual(await codeOf(`/usage?ownerId=team-9&${window}`, "Bearer nope"), [401, "unauthorized"]);
});
