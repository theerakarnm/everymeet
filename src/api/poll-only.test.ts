import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { fakeMeetRecorder, flush, mockR2, r2 } from "../test/setup.js";

mockR2();
const worker = fakeMeetRecorder();
// No WEBHOOK_URL: a start that names no webhookUrl has nowhere to send webhooks.
delete process.env.WEBHOOK_URL;
const { createApp } = await import("../web/server.js");
const { MeetSession, activeMeets } = await import("../meet/session.js");
const { pendingWebhooks } = await import("./outbox.js");
const { keys } = await import("../storage/keys.js");
const { newSessionId } = await import("../util/pin.js");

const app = createApp({ startMeet: (id, meet) => MeetSession.start(id, meet, () => {}) });
const SERVICE = `Bearer ${"k".repeat(40)}`;
const MEET = { url: "https://meet.google.com/abc-defg-hij", code: "abc-defg-hij" };

afterEach(async () => {
  for (const s of activeMeets.values()) await s.shutdown();
  activeMeets.clear();
});

test("a start without any webhook URL is refused with invalid_request, and nothing is started", async () => {
  const res = await app.request("/api/v1/recordings", {
    method: "POST",
    headers: { authorization: SERVICE, "content-type": "application/json" },
    body: JSON.stringify({ meetUrl: MEET.url, ownerId: "team-1" }),
  });
  assert.equal(res.status, 400);
  const { error } = await res.json();
  assert.equal(error.code, "invalid_request");
  assert.match(error.message, /webhookUrl/);
  assert.doesNotMatch(error.message, /whsec_|k{40}/, "no secret in the message");
  assert.equal(activeMeets.size, 0);
  assert.equal(worker.recordings.size, 0);
});

test("a recording started before the webhook rule, without a webhook URL, keeps recording and can still be polled", async () => {
  const id = newSessionId();
  const now = Date.now();
  const manifest = {
    id, requestedAt: now, startedAt: now, heartbeatAt: now, status: "recording" as const, participants: {},
    meet: { ...MEET, title: "Weekly", trigger: "api" as const, api: { client: "service", ownerId: "team-1", metadata: {} } },
  };
  r2.set(keys.manifest(id), Buffer.from(JSON.stringify(manifest)));
  worker.recordings.set(id, { job: {} as any, status: { state: "recording", captureStartedAt: now, consentPosted: false, segments: [] }, stopped: false });
  const s = MeetSession.resume(manifest, () => {});
  await flush(20);
  assert.equal(s.state, "recording");
  const polled = await app.request(`/api/v1/recordings/${id}`, { headers: { authorization: SERVICE } });
  assert.equal(polled.status, 200);
  assert.equal((await polled.json()).state, "recording");
  assert.deepEqual(pendingWebhooks(), [], "a failed notice has nowhere to go and queues nothing");
});
