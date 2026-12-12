import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { fakeMeetRecorder, mockR2 } from "../test/setup.js";

mockR2();
fakeMeetRecorder();
// No WEBHOOK_URL: a start that names no webhookUrl has nowhere to send webhooks.
delete process.env.WEBHOOK_URL;
const { createApp } = await import("../web/server.js");
const { MeetSession, activeMeets } = await import("../meet/session.js");
const { pendingWebhooks } = await import("./outbox.js");

const app = createApp({ startMeet: (meet) => MeetSession.start(meet, () => {}) });
const SERVICE = `Bearer ${"k".repeat(40)}`;

afterEach(async () => {
  for (const s of activeMeets.values()) await s.shutdown();
  activeMeets.clear();
});

test("a start without any webhook URL is allowed, queues no webhook, and the caller polls the recording", async () => {
  const res = await app.request("/api/v1/recordings", {
    method: "POST",
    headers: { authorization: SERVICE, "content-type": "application/json" },
    body: JSON.stringify({ meetUrl: "https://meet.google.com/abc-defg-hij", ownerId: "team-1" }),
  });
  assert.equal(res.status, 201);
  const { id } = await res.json();
  assert.equal(activeMeets.get("abc-defg-hij")!.manifest.meet.api!.webhookUrl, undefined);
  const polled = await app.request(`/api/v1/recordings/${id}`, { headers: { authorization: SERVICE } });
  assert.equal(polled.status, 200);
  assert.equal((await polled.json()).state, "starting");
  assert.deepEqual(pendingWebhooks(), []);
});
