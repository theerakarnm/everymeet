import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { fakeMeetRecorder, flush, mockEmail, mockR2, r2 } from "../test/setup.js";

let putFails: (key: string) => boolean = () => false;
let deleteFails = false;
let puts = 0;
mockR2({ failPuts: (key) => (puts++, putFails(key)), failDeletes: () => deleteFails });
mockEmail();
const worker = fakeMeetRecorder();
process.env.TRUST_PROXY = "true";
const { createApp } = await import("../web/server.js");
const { MeetSession, activeMeets } = await import("../meet/session.js");
const { keys } = await import("../storage/keys.js");

const app = createApp({ startMeet: (meet) => MeetSession.start(meet, () => {}) });
const SERVICE = `Bearer ${"k".repeat(40)}`;
const api = async (path: string, body?: unknown) =>
  app.request(`/api/v1${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: SERVICE, "content-type": "application/json", "x-forwarded-for": "10.9.2.1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const start = (code = "abc-defg-hij", ownerId = "team-idx") =>
  api("/recordings", { meetUrl: `https://meet.google.com/${code}`, ownerId, delivery: { mode: "webhook" } });
const indexKeys = () => [...r2.keys()].filter((k) => k.startsWith(keys.ownerPrefix("service", "team-idx")));
const failingOwner = (key: string) => key.startsWith(keys.ownerPrefix("service", "team-idx"));
const errorCode = async (res: Response) => (await res.json()).error.code;

/** Lets a start run to its end, moving the mocked clock past each owner list retry wait. */
async function settled(res: Promise<Response>): Promise<Response> {
  let done = false;
  void res.then(() => (done = true));
  while (!done) {
    await flush();
    mock.timers.tick(1_000);
  }
  return res;
}

beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));

afterEach(async () => {
  mock.timers.reset();
  for (const s of activeMeets.values()) await s.shutdown();
  activeMeets.clear();
  worker.recordings.clear();
  worker.requests.length = 0;
  worker.failStart = false;
  putFails = () => false;
  deleteFails = false;
  puts = 0;
  for (const k of [...r2.keys()].filter((k) => k.startsWith("api/"))) r2.delete(k);
});

test("the owner list entry is written before the recorder starts, and a storage that fails twice is retried", async () => {
  let failures = 2;
  putFails = () => failures-- > 0;
  const res = await settled(start());
  assert.equal(res.status, 201);
  const { id } = await res.json();
  assert.equal(indexKeys().length, 1);
  assert.ok(indexKeys()[0]!.endsWith(`-${id}`));
});

test("a storage that never takes the owner list entry answers 503 storage_unavailable after 3 tries and starts nothing", async () => {
  putFails = () => true;
  const pending = start();
  await flush(20);
  assert.equal(puts, 1);
  mock.timers.tick(249);
  await flush(20);
  assert.equal(puts, 1, "waits 250 ms after the first failure");
  mock.timers.tick(1);
  await flush(20);
  assert.equal(puts, 2);
  mock.timers.tick(999);
  await flush(20);
  assert.equal(puts, 2, "waits 1 s after the second failure");
  mock.timers.tick(1);
  const res = await pending;
  assert.equal(res.status, 503);
  assert.equal(await errorCode(res), "storage_unavailable");
  assert.equal(puts, 3);
  assert.equal(worker.requests.length, 0, "the recorder was never called");
  assert.equal(activeMeets.size, 0);
  putFails = () => false;
  assert.equal((await start()).status, 201, "the Meet code is free again");
});

test("a second start for a Meet code whose first start is still writing the owner list is busy, never already recording", async () => {
  putFails = () => true;
  const [a, b] = [start(), start()];
  const codes = [await errorCode(await settled(a)), await errorCode(await settled(b))];
  assert.deepEqual(codes.sort(), ["busy", "storage_unavailable"]);
  assert.equal(activeMeets.size, 0);
  assert.equal(worker.requests.length, 0, "the recorder was never called");
});

test("a start still retrying the owner list holds no recorder slot", async () => {
  putFails = failingOwner;
  assert.equal((await start("klm-nopq-rst", "team-ok")).status, 201);
  const retrying = start();
  await flush(20);
  assert.equal((await start("uvw-xyza-bcd", "team-ok")).status, 201, "the second slot is free while the first start retries");
  const res = await settled(retrying);
  assert.equal(await errorCode(res), "storage_unavailable");
  assert.equal(activeMeets.size, 2);
});

test("a start whose slot was taken while it wrote the owner list is busy and leaves no owner list entry", async () => {
  let failures = 1;
  putFails = (key) => failingOwner(key) && failures-- > 0;
  assert.equal((await start("klm-nopq-rst", "team-ok")).status, 201);
  const late = start();
  await flush(20);
  assert.equal((await start("uvw-xyza-bcd", "team-ok")).status, 201);
  const res = await settled(late);
  assert.equal(res.status, 503);
  assert.equal(await errorCode(res), "busy");
  assert.deepEqual(indexKeys(), []);
  assert.equal(activeMeets.has("abc-defg-hij"), false);
  assert.equal(worker.requests.length, 2, "only the two started recordings reached the recorder");
});

test("a start that fails at the recorder deletes its owner list entry and answers recorder_unavailable", async () => {
  worker.failStart = true;
  const failed = await start();
  assert.equal(failed.status, 503);
  assert.equal(await errorCode(failed), "recorder_unavailable");
  assert.deepEqual(indexKeys(), []);
  assert.equal(activeMeets.size, 0);
});

test("an owner list entry that could not be deleted after a recorder failure is skipped by the list and /usage", async () => {
  worker.failStart = true;
  deleteFails = true;
  const failed = await start();
  assert.equal(failed.status, 503);
  assert.equal(await errorCode(failed), "recorder_unavailable", "the failed delete does not replace the recorder error");
  assert.equal(indexKeys().length, 1, "the entry was written before the recorder was asked");

  const listed = await (await api("/recordings?ownerId=team-idx")).json();
  assert.deepEqual(listed.items, []);
  const now = Date.now();
  const usage = await (await api(`/usage?ownerId=team-idx&from=${new Date(now - 3_600_000).toISOString()}&to=${new Date(now + 3_600_000).toISOString()}`)).json();
  assert.equal(usage.count, 0);
});
