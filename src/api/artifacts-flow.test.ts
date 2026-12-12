import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, fakeMeetRecorder, flush, mockEmail, mockOpenRouter, mockR2, mockWebhooks, r2, sentWebhooks } from "../test/setup.js";

let deleteFails: (key: string) => boolean = () => false;
mockR2({ failDeletes: (key) => deleteFails(key) });
mockEmail();
mockWebhooks();
const worker = fakeMeetRecorder();
const recorderFetch = globalThis.fetch;
const SPOKEN = "สวัสดีครับ เริ่มประชุม";
mockOpenRouter((call) => {
  if (call.path === "/audio/transcriptions") return Response.json({ text: "", segments: [{ start: 0.3, end: 3, text: SPOKEN }] });
  return Response.json({ choices: [{ message: { content: call.body.max_tokens <= 2_000 ? "**ภาพรวม:** ทดสอบ" : "# สรุปการประชุม\nทดสอบ" } }] });
});
const openRouterFetch = globalThis.fetch;
globalThis.fetch = ((url: string, init?: RequestInit) =>
  (new URL(url).host === "meet-recorder.example.com" ? recorderFetch : openRouterFetch)(url, init)) as typeof fetch;
process.env.TRUST_PROXY = "true";
process.env.ARTIFACT_URL_TTL_SEC = "1200";
const { createApp } = await import("../web/server.js");
const { MeetSession } = await import("../meet/session.js");
const { processMeeting } = await import("../pipeline/run.js");
const { deliverDue } = await import("./outbox.js");
const { keys } = await import("../storage/keys.js");
const { SAMPLE_RATE } = await import("../config.js");
const { newSessionId } = await import("../util/pin.js");
const { saveEverywhere } = await import("../storage/manifest.js");

const NOW = Date.UTC(2026, 10, 21, 3, 0, 0);
let processing: Promise<void> | undefined;
const app = createApp({ startMeet: (meet) => MeetSession.start(meet, (m) => { processing = processMeeting({} as any, m); }) });
const SERVICE = `Bearer ${"k".repeat(40)}`;
const OPS = `Bearer ${"o".repeat(40)}`;
const api = (path: string, init: { method?: string; auth?: string } = {}) =>
  app.request(`/api/v1${path}`, { method: init.method ?? "GET", headers: { authorization: init.auth ?? SERVICE, "x-forwarded-for": "10.8.0.2" } });

/** A 20 s FLAC segment with a 3 s tone at 1 s, as the recorder stores it. */
const segment = (() => {
  const raw = join(dataDir, "artifacts-flow.raw");
  const flac = join(dataDir, "artifacts-flow.flac");
  const pcm = Buffer.alloc(SAMPLE_RATE * 20 * 2);
  for (let i = 0; i < SAMPLE_RATE * 3; i++) {
    pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE)), (SAMPLE_RATE + i) * 2);
  }
  writeFileSync(raw, pcm);
  execFileSync("ffmpeg", ["-v", "error", "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "1", "-i", raw, "-c:a", "flac", flac]);
  return readFileSync(flac);
})();

/** Starts a recording of `ownerId` over the API; unless `keepRunning`, the recorder reports the end 5 s later and processing runs. */
async function record(ownerId: string, o: { keepRunning?: boolean } = {}): Promise<string> {
  const started = await app.request("/api/v1/recordings", {
    method: "POST",
    headers: { authorization: SERVICE, "content-type": "application/json" },
    body: JSON.stringify({ meetUrl: "https://meet.google.com/abc-defg-hij", ownerId, delivery: { mode: "webhook" } }),
  });
  assert.equal(started.status, 201);
  const { id } = await started.json();
  if (o.keepRunning) return id;
  processing = undefined;
  r2.set(keys.segment(id, "meet", 0), segment);
  worker.recordings.get(id)!.status = {
    state: "ended", captureStartedAt: NOW + 60_000, consentPosted: true,
    segments: [{ index: 0, samples: SAMPLE_RATE * 20 }], end: { reason: "alone", leftCleanly: true },
  };
  mock.timers.tick(5_000);
  await flush(20);
  assert.ok(processing, "the end reached processing");
  await processing;
  return id;
}

/** Delivers the queued webhooks and returns the raw bodies of those about `id`, by type. */
async function webhooksOf(id: string): Promise<Record<string, string>> {
  sentWebhooks.length = 0;
  await deliverDue();
  return Object.fromEntries(sentWebhooks.filter((w) => JSON.parse(w.body).data.id === id).map((w) => [JSON.parse(w.body).type, w.body]));
}

const size = (key: string) => r2.get(key)!.length;
const usageOf = async (ownerId: string, auth = SERVICE) =>
  (await api(`/usage?ownerId=${ownerId}&from=2026-11-21T02:00:00Z&to=2026-11-21T04:00:00Z`, { auth })).json();
const keysUnder = (prefix: string) => [...r2.keys()].filter((k) => k.startsWith(prefix)).sort();
const remove = (id: string, auth = SERVICE) => api(`/recordings/${id}`, { method: "DELETE", auth });

test("minutes.ready lists the recording's files with type and size, and carries no link, PIN or transcript", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    const id = await record("team-files");
    const body = (await webhooksOf(id))["minutes.ready"]!;
    assert.deepEqual(JSON.parse(body).data.artifacts, [
      { name: "meeting.mp3", contentType: "audio/mpeg", bytes: size(keys.mixed(id)) },
      { name: "summary-full.md", contentType: "text/markdown; charset=utf-8", bytes: size(keys.summaryFull(id)) },
      { name: "summary-short.md", contentType: "text/markdown; charset=utf-8", bytes: size(keys.summaryShort(id)) },
      { name: "transcript.json", contentType: "application/json", bytes: size(keys.transcriptJson(id)) },
      { name: "transcript.txt", contentType: "text/plain; charset=utf-8", bytes: size(keys.transcript(id)) },
    ]);
    assert.ok(!body.includes("X-Amz") && !body.includes('"url"'), "no presigned link");
    const { pin } = JSON.parse(r2.get(keys.manifest(id))!.toString("utf8"));
    assert.ok(!("pin" in JSON.parse(body).data) && !body.includes(pin.hash), "no PIN");
    assert.ok(!body.includes(SPOKEN), "no transcript text");
  } finally {
    mock.timers.reset();
  }
});

test("artifacts are not ready before the minutes, then give the summaries, the transcript and audio links that expire after the configured time", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    const running = await record("team-files", { keepRunning: true });
    const early = await api(`/recordings/${running}/artifacts`);
    assert.equal(early.status, 409);
    assert.equal((await early.json()).error.code, "not_ready");
    worker.recordings.get(running)!.status = { state: "ended", segments: [], end: { reason: "not_admitted", leftCleanly: true } };
    mock.timers.tick(5_000);
    await flush(20);

    const id = await record("team-files");
    const res = await api(`/recordings/${id}/artifacts`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      id,
      summaryFull: "# สรุปการประชุม\nทดสอบ",
      summaryShort: "**ภาพรวม:** ทดสอบ",
      transcript: [{ start: 1.1, end: 3.8, text: SPOKEN }],
      audio: [{
        name: "meeting.mp3",
        contentType: "audio/mpeg",
        bytes: size(keys.mixed(id)),
        url: `https://r2.example.com/${keys.mixed(id)}?X-Amz-Expires=1200&X-Amz-Signature=test`,
        expiresAt: new Date(Date.now() + 1_200_000).toISOString(),
      }],
    });

    assert.equal((await api(`/recordings/${id}/artifacts`, { auth: OPS })).status, 404, "another client's recording");
    assert.equal((await api("/recordings/not-an-id/artifacts")).status, 404);
  } finally {
    mock.timers.reset();
  }
});

test("a missing transcript.json gives transcript null quietly; a corrupt one gives null and a warning that names the recording but not the body", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  const warnings = mock.method(console, "warn", () => {});
  try {
    const id = await record("team-files");
    const artifacts = async () => {
      const res = await api(`/recordings/${id}/artifacts`);
      assert.equal(res.status, 200);
      return res.json();
    };
    r2.delete(keys.transcriptJson(id));
    warnings.mock.resetCalls();
    assert.equal((await artifacts()).transcript, null, "a recording from before transcript.json");
    assert.equal(warnings.mock.callCount(), 0);

    for (const corrupt of ['[{"start": 1, "text": "cut-off-line', JSON.stringify([{ start: 1, end: 2, text: { line: "wrong-shape" } }])]) {
      r2.set(keys.transcriptJson(id), Buffer.from(corrupt));
      const body = await artifacts();
      assert.equal(body.transcript, null);
      assert.equal(body.summaryShort, "**ภาพรวม:** ทดสอบ", "the rest still comes");
    }
    const logged = warnings.mock.calls.map((c) => c.arguments.join(" "));
    assert.equal(logged.length, 2);
    for (const line of logged) assert.ok(line.includes("WARN") && line.includes(id), line);
    assert.ok(!logged.join("\n").includes("cut-off-line") && !logged.join("\n").includes("wrong-shape"), "no transcript body in the log");
  } finally {
    warnings.mock.restore();
    mock.timers.reset();
  }
});

test("serving the artifacts and deleting the recording never write an audio link to the logs", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  const methods = ["log", "info", "warn", "error"] as const;
  const spies = methods.map((name) => mock.method(console, name, () => {}));
  try {
    const id = await record("team-logs");
    const { audio } = await (await api(`/recordings/${id}/artifacts`)).json();
    assert.equal((await remove(id)).status, 204);
    const link = new URL(audio[0].url);
    const logged = spies.flatMap((s) => s.mock.calls.map((c) => c.arguments.map(String).join(" ")));
    assert.ok(logged.length > 0, "the spies saw the logs");
    for (const line of logged) {
      assert.ok(!line.includes("X-Amz") && !line.includes(`${link.host}${link.pathname}`), line);
    }
  } finally {
    for (const s of spies) s.mock.restore();
    mock.timers.reset();
  }
});

test("deleting a finished recording removes its files and owner list entry, keeps the /usage totals, and tells the webhook only its id", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    const kept = await record("team-del");
    const gone = await record("team-del");
    const before = await usageOf("team-del");
    assert.equal(before.count, 2);
    const { usage } = await (await api(`/recordings/${gone}`)).json();
    const [indexKey] = keysUnder(keys.ownerPrefix("service", "team-del")).filter((k) => k.endsWith(`-${gone}`));
    // The owner list entry holds the start request time, the manifest the later capture start.
    assert.notEqual(keys.ownerIndexEntry(indexKey!).startedAt, JSON.parse(r2.get(keys.manifest(gone))!.toString("utf8")).startedAt);

    const everything = keysUnder("");
    const opsBefore = await usageOf("team-del", OPS);
    assert.equal((await remove(gone, OPS)).status, 404, "another client's recording");
    assert.deepEqual(keysUnder(""), everything, "nothing was deleted");
    assert.deepEqual(await usageOf("team-del", OPS), opsBefore);

    sentWebhooks.length = 0;
    const res = await remove(gone);
    assert.equal(res.status, 204);
    assert.deepEqual(keysUnder(keys.meetingPrefix(gone)), []);
    assert.equal(r2.has(indexKey!), false);
    const tombstone = keys.usageTombstone("service", "team-del", NOW + 80_000, gone);
    assert.ok(tombstone.startsWith("usage-tombstones/service/team-del/"));
    assert.deepEqual(JSON.parse(r2.get(tombstone)!.toString("utf8")), { id: gone, state: "done", endedAt: "2026-11-21T03:01:20.000Z", usage });

    assert.equal((await api(`/recordings/${gone}`)).status, 404);
    assert.equal((await remove(gone)).status, 404, "a second delete");
    assert.deepEqual((await (await api("/recordings?ownerId=team-del")).json()).items.map((r: { id: string }) => r.id), [kept]);
    assert.deepEqual(await usageOf("team-del"), before);
    const window = async (from: string, to: string) => (await api(`/usage?ownerId=team-del&from=${from}&to=${to}`)).json();
    assert.equal((await window("2026-11-21T03:01:20Z", "2026-11-21T03:01:21Z")).count, 2, "the deleted recording ended at from");
    assert.equal((await window("2026-11-21T03:01:21Z", "2026-11-21T04:00:00Z")).count, 0, "both ended before from");
    assert.equal((await window("2026-11-21T02:00:00Z", "2026-11-21T03:01:20Z")).count, 0, "both ended at to");

    const deleted = (await webhooksOf(gone))["recording.deleted"]!;
    assert.deepEqual(JSON.parse(deleted).data, { id: gone, ownerId: "team-del", deletedAt: new Date(Date.now()).toISOString() });
  } finally {
    mock.timers.reset();
  }
});

test("a delete that fails halfway leaves a recording that /usage counts once, and a retry finishes it", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    const id = await record("team-retry");
    const before = await usageOf("team-retry");
    assert.equal(before.count, 1);
    // An owner list entry whose manifest is gone must not break /usage.
    r2.set(keys.ownerIndex("service", "team-retry", NOW + 1_000, newSessionId()), Buffer.alloc(0));
    assert.deepEqual(await usageOf("team-retry"), before);

    const [indexKey] = keysUnder(keys.ownerPrefix("service", "team-retry")).filter((k) => k.endsWith(`-${id}`));
    deleteFails = (key) => key === indexKey;
    const failed = await remove(id);
    assert.equal(failed.status, 500);
    assert.equal((await failed.json()).error.code, "internal_error");
    assert.equal((await api(`/recordings/${id}`)).status, 200, "the manifest is still there");
    assert.deepEqual(await usageOf("team-retry"), before, "counted once, not as kept and deleted");

    deleteFails = () => false;
    assert.equal((await remove(id)).status, 204);
    assert.deepEqual(keysUnder(keys.meetingPrefix(id)), []);
    assert.equal(r2.has(indexKey!), false);
    assert.deepEqual(await usageOf("team-retry"), before);
  } finally {
    deleteFails = () => false;
    mock.timers.reset();
  }
});

test("a recording that is still running or processing cannot be deleted", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    const id = await record("team-busy", { keepRunning: true });
    const running = await remove(id);
    assert.equal(running.status, 409);
    assert.equal((await running.json()).error.code, "recording_active");

    worker.recordings.get(id)!.status = { state: "ended", segments: [], end: { reason: "not_admitted", leftCleanly: true } };
    mock.timers.tick(5_000);
    await flush(20);
    const failed = JSON.parse(r2.get(keys.manifest(id))!.toString("utf8"));
    await saveEverywhere({ ...failed, status: "processing" });
    assert.equal((await remove(id)).status, 409, "processing");
    await saveEverywhere(failed);
    assert.equal((await remove(id)).status, 204, "a failed recording can be deleted");
  } finally {
    mock.timers.reset();
  }
});

test("a delete follows the listing across pages, so no object is left behind", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    const id = await record("team-pages");
    for (let i = 0; i < 2_500; i++) r2.set(keys.debug(id, `shot-${i}.png`), Buffer.alloc(1));
    assert.equal((await remove(id)).status, 204);
    assert.deepEqual(keysUnder(keys.meetingPrefix(id)), []);
  } finally {
    mock.timers.reset();
  }
});

test("a recording that never got an end time was not counted by /usage, so its delete keeps no tombstone and changes no total", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  try {
    const id = await record("team-noend");
    const { endedAt: _gone, ...unended } = JSON.parse(r2.get(keys.manifest(id))!.toString("utf8"));
    await saveEverywhere(unended);
    const before = await usageOf("team-noend");
    assert.equal(before.count, 0);
    assert.equal((await remove(id)).status, 204);
    assert.deepEqual(keysUnder(keys.usageTombstonePrefix("service", "team-noend")), []);
    assert.deepEqual(await usageOf("team-noend"), before);
  } finally {
    mock.timers.reset();
  }
});
