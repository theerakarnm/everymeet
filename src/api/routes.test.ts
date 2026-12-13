import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { fakeMeetRecorder, mockR2, r2 } from "../test/setup.js";

mockR2();
const worker = fakeMeetRecorder();
process.env.TRUST_PROXY = "true";
process.env.SOURCE_CODE_URL = "https://code.example.com/everymeet-fork";
const { createApp } = await import("../web/server.js");
const { MeetSession, activeMeets } = await import("../meet/session.js");
const { keys } = await import("../storage/keys.js");
const { newSessionId } = await import("../util/pin.js");

const app = createApp({ startMeet: (id, meet) => MeetSession.start(id, meet, () => {}) });
const SERVICE = `Bearer ${"k".repeat(40)}`;
const OPS = `Bearer ${"o".repeat(40)}`;
const JKU = "https://meet.google.com/abc-defg-hij";
const api = (path: string, o: { body?: unknown; method?: string; auth?: string; ip?: string } = {}) =>
  app.request(`/api/v1${path}`, {
    method: o.method ?? (o.body === undefined ? "GET" : "POST"),
    headers: { authorization: o.auth ?? SERVICE, "content-type": "application/json", "x-forwarded-for": o.ip ?? "10.9.0.1" },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
const start = (over: Record<string, unknown> = {}, auth = SERVICE) =>
  api("/recordings", { auth, body: { meetUrl: JKU, ownerId: "team-1", metadata: { plan: "pro" }, ...over } });

afterEach(async () => {
  for (const s of activeMeets.values()) await s.shutdown();
  activeMeets.clear();
});

test("without a valid API key the API answers 401 in JSON, and many bad keys from one IP get 429", async () => {
  const res = await api("/recordings?ownerId=team-1", { auth: "Bearer nope", ip: "10.9.1.1" });
  assert.equal(res.status, 401);
  assert.deepEqual((await res.json()).error.code, "unauthorized");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal((await api("/recordings?ownerId=team-1", { auth: "", ip: "10.9.1.1" })).status, 401);
  for (let i = 0; i < 28; i++) await api("/recordings?ownerId=team-1", { auth: "Bearer nope", ip: "10.9.1.1" });
  const limited = await api("/recordings?ownerId=team-1", { auth: "Bearer nope", ip: "10.9.1.1" });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
});

test("GET /source answers without an API key with the license and SOURCE_CODE_URL, while other routes still need a key", async () => {
  const res = await app.request("/api/v1/source");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { license: "AGPL-3.0-only", sourceCodeUrl: "https://code.example.com/everymeet-fork" });
  assert.equal(res.headers.get("x-content-type-options"), "nosniff", "under the security headers");
  assert.equal((await api("/recordings?ownerId=team-1", { auth: "", ip: "10.9.2.1" })).status, 401);
});

test("a client starts a recording, reads it, and stops it; another client can neither see nor stop it", async () => {
  const res = await start();
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(res.headers.get("location"), `/api/v1/recordings/${body.id}`);
  assert.equal(body.state, "starting");
  assert.equal(body.ownerId, "team-1");
  assert.deepEqual(body.metadata, { plan: "pro" });
  assert.equal("delivery" in body, false);
  const s = activeMeets.get("abc-defg-hij")!;
  assert.deepEqual(s.manifest.meet.api, {
    client: "service",
    ownerId: "team-1",
    metadata: { plan: "pro" },
    webhookUrl: "https://service.example.com/hooks/everymeet",
    options: { language: "th", summaryLevel: "detailed", maxDurationMin: 240 },
  });
  assert.equal(s.manifest.meet.trigger, "api");
  assert.ok(worker.recordings.has(body.id));
  assert.ok([...r2.keys()].some((k) => k.startsWith(keys.ownerPrefix("service", "team-1")) && k.endsWith(body.id)));
  assert.equal((await api(`/recordings/${body.id}`)).status, 200);
  assert.equal((await api(`/recordings/${body.id}`, { auth: OPS })).status, 404);
  assert.equal((await api(`/recordings/${body.id}/stop`, { method: "POST", auth: OPS })).status, 404);
  const stopped = await api(`/recordings/${body.id}/stop`, { method: "POST" });
  assert.equal(stopped.status, 202);
  assert.equal((await stopped.json()).stopping, true);
  assert.equal(worker.recordings.get(body.id)!.stopped, true);
});

test("bad input is refused with a code: the body, the Meet link, and the webhook URL", async () => {
  const codeOf = async (res: Response) => [res.status, (await res.json()).error.code];
  assert.deepEqual(await codeOf(await start({ ownerId: "has space" })), [400, "invalid_request"]);
  assert.deepEqual(await codeOf(await start({ ownerId: ".." })), [400, "invalid_request"]);
  assert.deepEqual(await codeOf(await start({ extra: 1 })), [400, "invalid_request"]);
  assert.deepEqual(await codeOf(await start({ delivery: { mode: "webhook" } })), [400, "invalid_request"], "delivery was removed");
  assert.deepEqual(await codeOf(await start({ meetUrl: "https://zoom.us/j/1" })), [400, "invalid_meet_url"]);
  const discord = { platform: "discord", guildId: "112233445566778899", channelId: "998877665544332211", meetUrl: undefined };
  assert.deepEqual(await codeOf(await start(discord)), [400, "platform_unavailable"], "this engine runs no Discord bot");
  assert.deepEqual(await codeOf(await start({ webhookUrl: "https://evil.test/h" })), [400, "webhook_url_not_allowed"]);
  assert.deepEqual(await codeOf(await start({ webhookUrl: "http://other.example.com/h" })), [400, "webhook_url_not_allowed"]);
  const raw = await app.request("/api/v1/recordings", { method: "POST", headers: { authorization: SERVICE, "content-type": "application/json" }, body: "{not json" });
  assert.deepEqual(await codeOf(raw), [400, "invalid_request"]);
  assert.equal(activeMeets.size, 0, "nothing was started");
  const ok = await start({ webhookUrl: "https://other.example.com/h" });
  assert.equal(ok.status, 201);
  assert.equal(activeMeets.get("abc-defg-hij")!.manifest.meet.api!.webhookUrl, "https://other.example.com/h");
});

test("per-recording language, summary level, summary instructions, consent message and duration limit are checked at the start, stored, and the limit reaches the recorder", async () => {
  const codeOf = async (res: Response) => [res.status, (await res.json()).error.code];
  for (const bad of [
    { language: "xx" },
    { language: "EN" },
    { maxDurationMin: 0 },
    { maxDurationMin: 241 },
    { maxDurationMin: 1.5 },
    { maxDurationMin: "30" },
    { summaryInstructions: "a".repeat(2001) },
    { summaryInstructions: "\u0007 " },
    { summaryLevel: "short" },
    { consentMessage: "x".repeat(501) },
    { consentMessage: "" },
    { consentMessage: "\n\t " },
    { consentMessage: "\u3000\u00A0 " },
    { consentMessage: "\u200B\u2060\uFEFF" },
  ]) {
    assert.deepEqual(await codeOf(await start(bad)), [400, "invalid_request"], JSON.stringify(bad));
  }
  assert.equal(activeMeets.size, 0, "nothing was started");
  const res = await start({
    language: "en",
    summaryLevel: "basic",
    maxDurationMin: 30,
    summaryInstructions: "Focus on\u0000 budget items.\nList owners.",
    consentMessage: " Recorded\nfor the minutes. ",
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(JSON.stringify(body).includes("budget"), false, "the instructions are never in an answer");
  assert.deepEqual(activeMeets.get("abc-defg-hij")!.manifest.meet.api!.options, {
    language: "en",
    summaryLevel: "basic",
    summaryInstructions: "Focus on budget items.\nList owners.",
    consentMessage: "Recorded for the minutes.",
    maxDurationMin: 30,
  });
  const { job } = worker.recordings.get(body.id)!;
  assert.equal(job.maxDurationMs, 30 * 60_000);
  assert.equal(job.consentMessage, "Recorded for the minutes.", "the Meet chat notice is the start's own, on one line");
  const bounds = { meetUrl: "https://meet.google.com/pqr-stuv-wxy", maxDurationMin: 240, summaryInstructions: "b".repeat(2000), consentMessage: ` ${"c".repeat(500)} ` };
  assert.equal((await start(bounds)).status, 201, "the bounds themselves are allowed");
});

test("the global limits answer 409 and 503", async () => {
  const res = await start();
  assert.equal(res.status, 201);
  const id = (await res.json()).id;
  const again = await (await start()).json();
  assert.deepEqual(again.error, { code: "already_recording", message: "This Google Meet call is already being recorded.", recordingId: id });
  assert.equal((await (await start({}, OPS)).json()).error.recordingId, undefined, "another client does not learn the id");
  assert.equal((await start({ meetUrl: "https://meet.google.com/pqr-stuv-wxy" })).status, 201);
  const busy = await start({ meetUrl: "https://meet.google.com/xyz-abcd-efg" });
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get("retry-after"), "60");
});

test("a recorder with no free slot answers 503 busy with Retry-After, and the start leaves nothing behind", async () => {
  worker.busy = true;
  try {
    const res = await start({ ownerId: "team-busy" });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, "busy");
    assert.equal(res.headers.get("retry-after"), "60");
  } finally {
    worker.busy = false;
  }
  assert.equal(activeMeets.size, 0);
  assert.deepEqual([...r2.keys()].filter((k) => k.startsWith(keys.ownerPrefix("service", "team-busy"))), [], "the owner list entry is removed");
  assert.match(worker.requests.at(-1)!, /^POST \/recordings\/[\w-]+\/stop$/, "a stop is still sent");
});

test("an owner's recordings are listed newest first, page by page, only for the client that started them", async () => {
  const T = Date.UTC(2026, 10, 20, 3);
  const seed = (startedAt: number, client = "service") => {
    const id = newSessionId();
    const m = {
      id, startedAt, endedAt: startedAt + 60_000, heartbeatAt: startedAt + 60_000, status: "done", endCode: "alone",
      participants: { meet: { displayName: "เสียงรวมจาก Google Meet", utterances: [], segments: [0], uploaded: [0] } },
      pin: { salt: "s", hash: "h" },
      meet: { url: JKU, code: "abc-defg-hij", title: "Weekly", trigger: "api", api: { client, ownerId: "team-2", metadata: {} } },
    };
    r2.set(keys.manifest(id), Buffer.from(JSON.stringify(m)));
    r2.set(keys.ownerIndex(client, "team-2", startedAt, id), Buffer.alloc(0));
    return id;
  };
  const older = seed(T);
  const newer = seed(T + 60 * 60_000);
  seed(T, "ops");
  r2.set(keys.summaryShort(newer), Buffer.from("สรุปสั้น"));
  const first = await (await api("/recordings?ownerId=team-2&limit=1")).json();
  assert.deepEqual(first.items.map((i: { id: string }) => i.id), [newer]);
  assert.ok(first.nextCursor);
  const second = await (await api(`/recordings?ownerId=team-2&limit=1&cursor=${first.nextCursor}`)).json();
  assert.deepEqual(second.items.map((i: { id: string }) => i.id), [older]);
  assert.equal(second.nextCursor, undefined);
  const one = await (await api(`/recordings/${newer}`)).json();
  assert.equal(one.state, "done");
  assert.equal(one.durationSeconds, 60);
  assert.equal(one.summaryShort, "สรุปสั้น");
  assert.equal("playbackUrl" in one, false);
  assert.equal((await api("/recordings?ownerId=")).status, 400);
});
