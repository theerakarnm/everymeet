import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fakeMeetRecorder, flush, mockR2, r2 } from "../test/setup.js";

let failLists = false;
mockR2({ failLists: () => failLists });
const worker = fakeMeetRecorder();
process.env.TRUST_PROXY = "true";
const { createApp } = await import("../web/server.js");
const { MeetSession, activeMeets } = await import("../meet/session.js");
const { keys } = await import("../storage/keys.js");
const { saveLocal } = await import("../storage/manifest.js");

const app = createApp({ startMeet: (id, meet) => MeetSession.start(id, meet, () => {}) });
const SERVICE = `Bearer ${"k".repeat(40)}`;
const OPS = `Bearer ${"o".repeat(40)}`;
const KEY = "order-4711/start";
const BODY = { meetUrl: "https://meet.google.com/abc-defg-hij", ownerId: "team-1", metadata: { plan: "pro", seat: "a" } };
const start = (o: { body?: object; key?: string; auth?: string; engine?: typeof app } = {}) =>
  (o.engine ?? app).request("/api/v1/recordings", {
    method: "POST",
    headers: {
      authorization: o.auth ?? SERVICE,
      "content-type": "application/json",
      "x-forwarded-for": "10.9.5.1",
      ...(o.key === undefined ? {} : { "idempotency-key": o.key }),
    },
    body: JSON.stringify(o.body ?? BODY),
  });
const errorOf = async (res: Response) => [res.status, (await res.json()).error.code];
const stopAll = async () => {
  for (const s of activeMeets.values()) await s.shutdown();
  activeMeets.clear();
};

beforeEach(() => mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.UTC(2026, 11, 12, 3) }));
afterEach(async () => {
  await stopAll();
  mock.timers.reset();
  worker.failStart = false;
  failLists = false;
  for (const k of [...r2.keys()].filter((k) => k.startsWith("idempotency/"))) r2.delete(k);
});

test("the same key and body answer with the first recording, and only one bot is started", async () => {
  const first = await start({ key: KEY });
  assert.equal(first.status, 201);
  const { id } = await first.json();
  const startsBefore = worker.recordings.size;
  // The same body with its keys in another order is the same request.
  const again = await start({ key: KEY, body: { metadata: { seat: "a", plan: "pro" }, ownerId: "team-1", meetUrl: BODY.meetUrl } });
  assert.equal(again.status, 200);
  assert.equal(again.headers.get("idempotent-replayed"), "true");
  assert.equal(again.headers.get("location"), `/api/v1/recordings/${id}`);
  assert.equal((await again.json()).id, id);
  assert.equal(worker.recordings.size, startsBefore, "no second bot");
  const stored = [...r2.keys()].filter((k) => k.startsWith("idempotency/"));
  assert.deepEqual(stored, [`idempotency/service/${createHash("sha256").update(KEY).digest("hex")}.json`], "stored under the hash, never the key");
  assert.deepEqual(Object.keys(JSON.parse(r2.get(stored[0]!)!.toString())).sort(), ["bodyHash", "createdAt", "recordingId"]);
});

test("the same key with another body answers 422 idempotency_key_reused and starts nothing", async () => {
  assert.equal((await start({ key: KEY })).status, 201);
  const startsBefore = worker.recordings.size;
  assert.deepEqual(await errorOf(await start({ key: KEY, body: { ...BODY, title: "Other" } })), [422, "idempotency_key_reused"]);
  assert.equal(worker.recordings.size, startsBefore);
});

test("a key is the caller's own: another client with the same key starts its own recording", async () => {
  assert.equal((await start({ key: KEY })).status, 201);
  const other = await start({ key: KEY, auth: OPS, body: { ...BODY, meetUrl: "https://meet.google.com/pqr-stuv-wxy" } });
  assert.equal(other.status, 201);
});

test("after 24 hours the key starts a new recording", async () => {
  const first = await (await start({ key: KEY })).json();
  await stopAll();
  mock.timers.tick(24 * 3_600_000 - 1);
  assert.equal((await start({ key: KEY })).status, 200, "still the first one just before 24 h");
  mock.timers.tick(1);
  const later = await start({ key: KEY });
  assert.equal(later.status, 201);
  assert.notEqual((await later.json()).id, first.id);
});

test("a key whose recording was deleted answers 404 and starts nothing", async () => {
  const { id } = await (await start({ key: KEY })).json();
  await stopAll();
  const m = JSON.parse(r2.get(keys.manifest(id))!.toString());
  const done = { ...m, status: "done", endedAt: m.startedAt + 60_000 };
  saveLocal(done);
  r2.set(keys.manifest(id), Buffer.from(JSON.stringify(done)));
  const deleted = await app.request(`/api/v1/recordings/${id}`, { method: "DELETE", headers: { authorization: SERVICE, "x-forwarded-for": "10.9.5.1" } });
  assert.equal(deleted.status, 204);
  const startsBefore = worker.recordings.size;
  assert.deepEqual(await errorOf(await start({ key: KEY })), [404, "not_found"]);
  assert.equal(worker.recordings.size, startsBefore);
  mock.timers.tick(5 * 60_000);
  assert.deepEqual(await errorOf(await start({ key: KEY })), [404, "not_found"], "still deleted once a start without a manifest would count as never run");
  assert.equal(worker.recordings.size, startsBefore);
});

/** Claims KEY in an engine whose start never finishes, as if the engine stopped mid-start; `app` is the engine after the restart. */
async function claimThenStop() {
  const stopped = createApp({ startMeet: () => new Promise(() => {}) });
  void start({ key: KEY, engine: stopped });
  await flush(20);
  assert.equal([...r2.keys()].filter((k) => k.startsWith("idempotency/")).length, 1, "the key is claimed");
}

test("a key claimed by a start that may still be running answers 409 in_progress and starts nothing", async () => {
  await claimThenStop();
  assert.deepEqual(await errorOf(await start({ key: KEY })), [409, "in_progress"]);
  mock.timers.tick(5 * 60_000 - 1);
  assert.deepEqual(await errorOf(await start({ key: KEY })), [409, "in_progress"]);
  assert.equal(activeMeets.size, 0);
});

test("a key whose start never ran is taken over after 5 minutes: one retry starts the recording and the key replays it", async () => {
  await claimThenStop();
  mock.timers.tick(5 * 60_000);
  const [a, b] = await Promise.all([start({ key: KEY }), start({ key: KEY })]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  const [created, refused] = a.status === 201 ? [a, b] : [b, a];
  assert.equal((await refused.json()).error.code, "in_progress");
  const { id } = await created.json();
  assert.equal(activeMeets.size, 1);
  const replayed = await start({ key: KEY });
  assert.equal(replayed.status, 200);
  assert.equal((await replayed.json()).id, id);
});

test("a replay while the storage cannot be listed answers 503 storage_unavailable and starts nothing", async () => {
  await claimThenStop();
  const startsBefore = worker.recordings.size;
  failLists = true;
  const res = await start({ key: KEY });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "storage_unavailable");
  assert.equal(res.headers.get("retry-after"), "60");
  assert.equal(worker.recordings.size, startsBefore);
  assert.equal(activeMeets.size, 0);
});

test("two identical starts at once start one recording; the second is told the first is in progress", async () => {
  const [a, b] = await Promise.all([start({ key: KEY }), start({ key: KEY })]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  assert.equal((await (a.status === 409 ? a : b).json()).error.code, "in_progress");
  assert.equal(activeMeets.size, 1);
  const replayed = await start({ key: KEY });
  assert.equal(replayed.status, 200, "once the first answered, the key replays it");
});

test("a start that failed gives its key back, so a retry starts instead of replaying the failure", async () => {
  worker.failStart = true;
  assert.deepEqual(await errorOf(await start({ key: KEY })), [503, "recorder_unavailable"]);
  await flush(20);
  worker.failStart = false;
  assert.equal((await start({ key: KEY })).status, 201);
});

test("a key that is not 1 to 255 printable ASCII characters is refused", async () => {
  for (const key of ["", "k".repeat(256), "clé", "tab\there"]) {
    assert.deepEqual(await errorOf(await start({ key })), [400, "invalid_request"], JSON.stringify(key));
  }
  assert.equal(activeMeets.size, 0);
  assert.equal((await start({ key: " ~".repeat(127) + "!" })).status, 201, "255 printable characters are fine");
});
