import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, fakeMeetRecorder, flush, mockEmail, mockOpenRouter, mockR2, mockWebhooks, r2, sentWebhooks } from "../test/setup.js";

mockR2();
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
const { createApp } = await import("../web/server.js");
const { MeetSession } = await import("../meet/session.js");
const { processMeeting } = await import("../pipeline/run.js");
const { deliverDue } = await import("./outbox.js");
const { keys } = await import("../storage/keys.js");
const { SAMPLE_RATE } = await import("../config.js");

const NOW = Date.UTC(2026, 10, 21, 3, 0, 0);
let processing: Promise<void> | undefined;
const app = createApp({ startMeet: (meet) => MeetSession.start(meet, (m) => { processing = processMeeting({} as any, m); }) });
const SERVICE = `Bearer ${"k".repeat(40)}`;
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
