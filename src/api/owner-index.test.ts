import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { fakeMeetRecorder, mockEmail, mockR2, r2 } from "../test/setup.js";

let putFails: () => boolean = () => false;
let puts = 0;
mockR2({ failPuts: () => (puts++, putFails()) });
mockEmail();
const worker = fakeMeetRecorder();
process.env.TRUST_PROXY = "true";
const { createApp } = await import("../web/server.js");
const { MeetSession, activeMeets } = await import("../meet/session.js");
const { keys } = await import("../storage/keys.js");

const app = createApp({ startMeet: (meet) => MeetSession.start(meet, () => {}) });
const SERVICE = `Bearer ${"k".repeat(40)}`;
const api = (path: string, body?: unknown) =>
  app.request(`/api/v1${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: SERVICE, "content-type": "application/json", "x-forwarded-for": "10.9.2.1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const start = () => api("/recordings", { meetUrl: "https://meet.google.com/abc-defg-hij", ownerId: "team-idx", delivery: { mode: "webhook" } });
const indexKeys = () => [...r2.keys()].filter((k) => k.startsWith(keys.ownerPrefix("service", "team-idx")));

afterEach(async () => {
  for (const s of activeMeets.values()) await s.shutdown();
  activeMeets.clear();
  worker.recordings.clear();
  worker.requests.length = 0;
  worker.failStart = false;
  putFails = () => false;
  puts = 0;
  for (const k of indexKeys()) r2.delete(k);
});

test("the owner list entry is written before the recorder starts, and a storage that fails twice is retried", async () => {
  let failures = 2;
  putFails = () => failures-- > 0;
  const res = await start();
  assert.equal(res.status, 201);
  const { id } = await res.json();
  assert.equal(indexKeys().length, 1);
  assert.ok(indexKeys()[0]!.endsWith(`-${id}`));
});

test("a storage that never takes the owner list entry answers 503 storage_unavailable after 3 tries and starts nothing", async () => {
  putFails = () => true;
  const res = await start();
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "storage_unavailable");
  assert.equal(puts, 3);
  assert.equal(worker.requests.length, 0, "the recorder was never called");
  assert.equal(activeMeets.size, 0);
  putFails = () => false;
  assert.equal((await start()).status, 201, "the Meet code is free again");
});

test("an owner list entry left by a start that failed at the recorder is skipped by the list and /usage", async () => {
  worker.failStart = true;
  const failed = await start();
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).error.code, "recorder_unavailable");
  assert.equal(indexKeys().length, 1, "the entry was written before the recorder was asked");

  const listed = await (await api("/recordings?ownerId=team-idx")).json();
  assert.deepEqual(listed.items, []);
  const now = Date.now();
  const usage = await (await api(`/usage?ownerId=team-idx&from=${new Date(now - 3_600_000).toISOString()}&to=${new Date(now + 3_600_000).toISOString()}`)).json();
  assert.equal(usage.count, 0);
});
