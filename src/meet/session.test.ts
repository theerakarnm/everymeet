/**
 * The bot side of a Google Meet recording, driven through a scripted meet-recorder Worker
 * with the clock under test control. R2 is in memory; webhooks stay in the outbox.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, FAKE_MEET_AUTH, fakeMeetRecorder, flush, mockR2, r2 } from "../test/setup.js";

// Not the default 2, so the limit test shows that the cap comes from the configuration.
process.env.MAX_CONCURRENT_RECORDINGS = "3";
mockR2();
const worker = fakeMeetRecorder();
const { MeetSession, MeetRefused, activeMeets } = await import("./session.js");
const { keys } = await import("../storage/keys.js");
const { SAMPLE_RATE, SEGMENT_SAMPLES, MEET_ADMIT_TIMEOUT_MS, MEET_MAX_DURATION_LIMIT_MIN } = await import("../config.js");
const { pendingWebhooks } = await import("../api/outbox.js");
const { newSessionId } = await import("../util/pin.js");

const MIN = 60_000;
const NOW = Date.UTC(2026, 9, 12, 3, 0, 0);
const MEET = { url: "https://meet.google.com/abc-defg-hij", code: "abc-defg-hij" };
const API_WEBHOOK = { client: "service", ownerId: "team-1", metadata: { plan: "pro" }, webhookUrl: "https://service.example.com/hooks/everymeet" };

function harness(meet = MEET) {
  const finished: any[] = [];
  const onFinished = (m: any) => void finished.push(structuredClone(m));
  const info = { ...meet, title: "Weekly standup", trigger: "api" as const, api: API_WEBHOOK };
  const start = () => MeetSession.start(newSessionId(), info, onFinished);
  return { finished, onFinished, start };
}
const remote = (id: string) => worker.recordings.get(id)!;
const stored = (id: string) => JSON.parse(r2.get(keys.manifest(id))!.toString());
const hooksFor = (id: string) => pendingWebhooks().map((e) => JSON.parse(e.body)).filter((b) => b.data.id === id);
const advance = async (ms: number) => {
  mock.timers.tick(ms);
  await flush(20); // a poll goes through fetch, Response.json() and the R2 mock
};

beforeEach(() => {
  worker.down = false;
  worker.failStart = false;
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
});
afterEach(async () => {
  for (const s of activeMeets.values()) await s.shutdown();
  activeMeets.clear();
  mock.timers.reset();
});

test("starting sends the link, the session file and the timings to the recorder, and stores a Meet manifest without Discord fields or the session", async () => {
  const s = await harness().start();
  assert.deepEqual(remote(s.id).job, {
    meetUrl: MEET.url,
    authState: FAKE_MEET_AUTH,
    sampleRate: SAMPLE_RATE,
    segmentSamples: SEGMENT_SAMPLES,
    admitTimeoutMs: 15 * MIN,
    aloneTimeoutMs: 3 * MIN,
    maxDurationMs: 240 * MIN,
  });
  assert.equal(worker.authorizations.at(-1), `Bearer ${"m".repeat(40)}`);
  assert.equal(activeMeets.get(MEET.code), s);
  assert.equal(s.state, "starting");
  const raw = r2.get(keys.manifest(s.id))!.toString();
  assert.deepEqual(JSON.parse(raw).meet, {
    ...MEET,
    title: "Weekly standup",
    trigger: "api",
    api: API_WEBHOOK,
  });
  assert.equal(JSON.parse(raw).guildId, undefined);
  assert.ok(!raw.includes("fake-session-cookie"), "the bot account session never reaches R2");
});

test("the recorder's state is followed quietly, and when everyone left the meeting goes to processing", async () => {
  const h = harness();
  const s = await h.start();
  const rec = remote(s.id);
  rec.status = { state: "waiting", segments: [] };
  await advance(5_000);
  assert.equal(s.state, "waiting", "the API shows the state, so it is polled every 5 s");
  rec.status = { state: "recording", captureStartedAt: NOW + 40_000, consentPosted: true, segments: [] };
  await advance(5_000);
  assert.equal(s.state, "recording");
  assert.deepEqual(hooksFor(s.id).map((h) => h.type), ["recording.started"], "once capture began, and nothing else while things go well");
  await advance(15_000);
  assert.equal(hooksFor(s.id).length, 1, "sent once");

  rec.status = {
    ...rec.status,
    state: "ended",
    segments: [{ index: 0, samples: SEGMENT_SAMPLES }, { index: 1, samples: 10 * SAMPLE_RATE }],
    end: { reason: "alone", leftCleanly: true },
  };
  await advance(15_000);
  assert.equal(activeMeets.get(MEET.code), undefined);
  assert.equal(stored(s.id).status, "processing");
  const m = h.finished.at(-1);
  assert.equal(m.status, "processing");
  assert.equal(m.startedAt, NOW + 40_000);
  assert.equal(m.endedAt, NOW + 40_000 + 310_000, "5 min + 10 s of audio");
  assert.equal(m.endReason, "ไม่มีผู้เข้าร่วมคนอื่นอยู่ในห้องแล้ว");
  assert.deepEqual(m.participants.meet, {
    displayName: "เสียงรวมจาก Google Meet",
    utterances: [],
    segments: [0, 1],
    uploaded: [0, 1],
  });
});

test("if the notice could not be posted in the Meet chat, the API caller gets recording.notice_failed once, so it can tell the participants", async () => {
  const s = await harness().start();
  remote(s.id).status = { state: "recording", captureStartedAt: NOW, consentPosted: false, segments: [] };
  await advance(15_000);
  await advance(15_000);
  // Queued at the same instant, so their order is not defined.
  assert.deepEqual(hooksFor(s.id).map((h) => h.type).sort(), ["recording.notice_failed", "recording.started"]);
});

test("a call that ends before any poll saw it recording still reports its start, then its end", async () => {
  const s = await harness().start();
  remote(s.id).status = {
    state: "ended",
    captureStartedAt: NOW,
    consentPosted: true,
    segments: [{ index: 0, samples: 3 * SAMPLE_RATE }],
    end: { reason: "alone", leftCleanly: true },
  };
  await advance(5_000);
  assert.deepEqual(hooksFor(s.id).map((h) => h.type).sort(), ["recording.ended", "recording.started"]);
});

test("stop asks the recorder to leave and keeps its reason once the recorder reports the end", async () => {
  const h = harness();
  const s = await h.start();
  const rec = remote(s.id);
  rec.status = { state: "recording", captureStartedAt: NOW, consentPosted: true, segments: [] };
  await advance(15_000);
  await s.requestStop("หยุดโดย dave@example.com จากหน้าเว็บ");
  assert.equal(rec.stopped, true);
  assert.equal(s.stopping, true);
  assert.equal(activeMeets.get(MEET.code), s, "still active until the recorder confirms");
  rec.status = { ...rec.status, state: "ended", segments: [{ index: 0, samples: 60 * SAMPLE_RATE }], end: { reason: "stopped", leftCleanly: true } };
  await advance(15_000);
  assert.equal(h.finished.at(-1).endReason, "หยุดโดย dave@example.com จากหน้าเว็บ");
  assert.equal(h.finished.at(-1).endedAt, NOW + 60_000);
});

test("a stop whose reply comes after the poll already saw the end still keeps its reason", async () => {
  const h = harness();
  const s = await h.start();
  const rec = remote(s.id);
  rec.status = { state: "recording", captureStartedAt: NOW, consentPosted: true, segments: [] };
  await advance(15_000);
  const realFetch = globalThis.fetch;
  let reply!: () => void;
  const held = new Promise<void>((resolve) => (reply = resolve));
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    if (init.method === "POST" && String(url).endsWith("/stop")) await held;
    return realFetch(url, init);
  }) as typeof fetch;
  try {
    const stopping = s.requestStop("หยุดโดย dave@example.com จากหน้าเว็บ");
    rec.status = { ...rec.status, state: "ended", segments: [{ index: 0, samples: 60 * SAMPLE_RATE }], end: { reason: "stopped", leftCleanly: true } };
    await advance(15_000);
    reply();
    await stopping;
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(h.finished.at(-1).endReason, "หยุดโดย dave@example.com จากหน้าเว็บ");
});

test("a stop that cannot reach the recorder throws, and the recording goes on", async () => {
  const s = await harness().start();
  worker.down = true;
  await assert.rejects(s.requestStop("หยุดโดย dave@example.com จากหน้าเว็บ"));
  assert.equal(s.stopping, false);
  assert.equal(activeMeets.get(MEET.code), s);
});

test("a call the bot never got into is marked failed with its end code and reason, is not processed, and reports recording.failed", async () => {
  for (const [reason, expected] of [
    ["denied", "บอทไม่ได้รับอนุญาตให้เข้าห้อง"],
    ["not_admitted", "ไม่มีใครรับบอทเข้าห้อง"],
    ["auth_expired", "บัญชี Google ของบอทหมดอายุการเข้าสู่ระบบ"],
    ["join_failed", "หน้า Google Meet ไม่มีปุ่มเข้าร่วม"],
    ["stopped", "มีคนกดหยุดบันทึก"],
  ] as const) {
    const h = harness();
    const s = await h.start();
    remote(s.id).status = { state: "ended", segments: [], end: { reason, leftCleanly: true } };
    await advance(15_000);
    assert.equal(stored(s.id).endCode, reason);
    assert.equal(stored(s.id).endReason, expected, reason);
    assert.deepEqual(hooksFor(s.id).map((hook) => hook.type), ["recording.failed"], reason);
    assert.equal(h.finished.length, 0, reason);
    assert.equal(stored(s.id).status, "failed", reason);
    assert.equal(activeMeets.get(MEET.code), undefined, reason);
  }
});

test("audio from a recorder that died mid-call is still processed and flagged as recovered", async () => {
  const h = harness();
  const s = await h.start();
  remote(s.id).status = {
    state: "ended",
    captureStartedAt: NOW,
    consentPosted: true,
    segments: [{ index: 0, samples: 90 * SAMPLE_RATE }],
    end: { reason: "container_lost", detail: "no report for 3 minutes", leftCleanly: false },
  };
  await advance(15_000);
  const m = h.finished.at(-1);
  assert.equal(m.recovered, true);
  assert.equal(m.endReason, "เครื่องบันทึก Google Meet หยุดทำงานโดยไม่คาดคิด");
});

test("a network outage does not end the meeting: the bot keeps following the recorder and processes it when it is back", async () => {
  const h = harness();
  const s = await h.start();
  worker.down = true;
  await advance(30 * MIN);
  assert.equal(activeMeets.get(MEET.code), s, "still following");
  worker.down = false;
  remote(s.id).status = {
    state: "ended",
    captureStartedAt: NOW + 60_000,
    consentPosted: true,
    segments: [{ index: 0, samples: SEGMENT_SAMPLES }],
    end: { reason: "alone", leftCleanly: true },
  };
  await advance(15_000);
  assert.equal(h.finished.at(-1).id, s.id);
  assert.equal(h.finished.at(-1).status, "processing");
});

test("LONGEST_MEET_MS is the admit timeout, the longest allowed recording, the give-up grace and one poll tick", async () => {
  const { LONGEST_MEET_MS, GIVE_UP_GRACE_MS } = await import("./session.js");
  assert.equal(MEET_ADMIT_TIMEOUT_MS, 15 * MIN);
  assert.equal(MEET_MAX_DURATION_LIMIT_MIN, 360);
  assert.equal(GIVE_UP_GRACE_MS, 60 * MIN);
  assert.equal(LONGEST_MEET_MS, (15 + 360 + 60) * MIN + 5_000);
});

test("the bot gives up only after the recorder's own deadline has passed, and reports the recording lost", async () => {
  const s = await harness().start();
  worker.down = true;
  const giveUp = (15 + 240 + 60) * MIN; // admit timeout + MEET_MAX_DURATION_MIN + GIVE_UP_GRACE_MS
  await advance(giveUp - 15_000);
  assert.ok(activeMeets.get(MEET.code), "still following");
  await advance(15_000);
  assert.equal(activeMeets.get(MEET.code), undefined);
  assert.equal(stored(s.id).endCode, "recorder_lost");
  assert.deepEqual(hooksFor(s.id).map((h) => h.type), ["recording.failed"]);
});

test("a recording's own duration limit goes to the recorder, moves the give-up time, and names itself in the end reason", async () => {
  const api = { ...API_WEBHOOK, options: { language: "th" as const, summaryLevel: "detailed" as const, maxDurationMin: 30 } };
  const s = await MeetSession.start(newSessionId(), { ...MEET, title: "Short", trigger: "api", api }, () => {});
  assert.equal(remote(s.id).job.maxDurationMs, 30 * MIN);
  worker.down = true;
  await advance((15 + 30 + 60) * MIN - 15_000);
  assert.ok(activeMeets.get(MEET.code), "still following before its own deadline");
  await advance(15_000);
  assert.equal(activeMeets.get(MEET.code), undefined, "given up after admit timeout + 30 min + grace, not 240 min");

  worker.down = false;
  const t = await MeetSession.start(newSessionId(), { ...MEET, title: "Short", trigger: "api", api }, () => {});
  remote(t.id).status = { state: "ended", captureStartedAt: Date.now(), consentPosted: true, segments: [{ index: 0, samples: SAMPLE_RATE }], end: { reason: "max_duration", leftCleanly: true } };
  await advance(15_000);
  assert.equal(stored(t.id).endReason, "บันทึกครบเวลาสูงสุด 30 นาที");
});

test("after a bot restart a Meet recording is re-attached by its Meet code", async () => {
  const h = harness();
  const s = await h.start();
  remote(s.id).status = { state: "recording", captureStartedAt: NOW, consentPosted: true, segments: [] };
  await advance(15_000);
  await s.shutdown();
  activeMeets.clear();

  MeetSession.resume(structuredClone(s.manifest), h.onFinished);
  await flush();
  assert.ok(activeMeets.get(MEET.code), "re-registered");
  remote(s.id).status = { ...remote(s.id).status, state: "ended", segments: [{ index: 0, samples: SEGMENT_SAMPLES }], end: { reason: "meeting_ended", leftCleanly: true } };
  await advance(15_000);
  assert.equal(h.finished.at(-1).id, s.id);
  assert.equal(h.finished.at(-1).recovered, undefined);
});

test("if the recorder cannot start, a stop is still sent, the error reaches the caller, and nothing blocks the next try", async () => {
  const h = harness();
  worker.failStart = true;
  await assert.rejects(h.start(), /HTTP 500/);
  await flush(20);
  assert.match(worker.requests.at(-1)!, /^POST \/recordings\/[\w-]+\/stop$/, "a start that timed out on our side must not leave a bot joining");
  assert.equal(activeMeets.get(MEET.code), undefined);
  worker.failStart = false;
  assert.ok(await h.start());
});

test("a broken session file is reported without quoting it, before any recorder is started", async () => {
  const h = harness();
  const path = join(dataDir, "meet-auth.json");
  writeFileSync(path, '{"cookies":[{"value":"leaky-cookie"');
  try {
    const before = worker.requests.length;
    await assert.rejects(h.start(), (err: Error) => /not valid JSON/.test(err.message) && !err.message.includes("leaky"));
    assert.ok(worker.requests.slice(before).every((r) => r.endsWith("/stop")), "no start request was sent");
  } finally {
    writeFileSync(path, FAKE_MEET_AUTH);
  }
});

test("one recording per Meet call and at most MAX_CONCURRENT_RECORDINGS at once; refused starts reach no recorder, and a finished call frees its slot", async () => {
  const first = await harness().start();
  const other = { url: "https://meet.google.com/pqr-stuv-wxy", code: "pqr-stuv-wxy" };
  const third = { url: "https://meet.google.com/lmn-opqr-stu", code: "lmn-opqr-stu" };
  const fourth = { url: "https://meet.google.com/xyz-abcd-efg", code: "xyz-abcd-efg" };
  const before = worker.requests.length;
  await assert.rejects(harness().start(), (err) => err instanceof MeetRefused && err.reason === "already_recording");
  assert.equal(worker.requests.length, before, "nothing sent for a refused start");
  await harness(other).start();
  await harness(third).start();
  await assert.rejects(
    harness(fourth).start(),
    (err) => err instanceof MeetRefused && err.reason === "busy" && err.message === "at most 3 Google Meet recordings run at once",
  );
  assert.equal(activeMeets.size, 3);
  remote(first.id).status = { state: "ended", segments: [], end: { reason: "denied", leftCleanly: true } };
  await advance(15_000);
  assert.ok(await harness(fourth).start(), "the slot is free again");
});

test("an API recording reports a failed chat notice and its end by webhook", async () => {
  const s = await MeetSession.start(newSessionId(), { ...MEET, title: "API call", trigger: "api", api: API_WEBHOOK }, () => {});
  remote(s.id).status = { state: "recording", captureStartedAt: NOW + MIN, consentPosted: false, segments: [] };
  await advance(15_000);
  remote(s.id).status = {
    state: "ended",
    captureStartedAt: NOW + MIN,
    consentPosted: false,
    segments: [{ index: 0, samples: SAMPLE_RATE * 60 }],
    end: { reason: "alone", leftCleanly: true },
  };
  await advance(15_000);
  const hooks = hooksFor(s.id);
  assert.deepEqual(hooks.map((h) => h.type).sort(), ["recording.ended", "recording.notice_failed", "recording.started"]);
  const started = hooks.find((h) => h.type === "recording.started").data;
  assert.equal(started.state, "recording");
  assert.equal(started.startedAt, new Date(NOW + MIN).toISOString(), "the capture start");
  assert.equal(started.usage, null);
  const ended = hooks.find((h) => h.type === "recording.ended").data;
  assert.equal(ended.client, "service");
  assert.equal(ended.ownerId, "team-1");
  assert.deepEqual(ended.metadata, { plan: "pro" });
  assert.equal(ended.state, "processing");
  assert.equal(ended.endCode, "alone");
  assert.equal(ended.durationSeconds, 60);
  assert.equal(ended.meetCode, MEET.code);
});
