import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordingJob } from "../../src/meet/protocol.js";
import { dockerEngine, RECORDING_LABEL, type RunnerSettings } from "./docker-engine.js";
import { fakeClock, fakeDockerDaemon, type FakeClock } from "./fakes.js";
import { JOB_FETCH_TIMEOUT_MS, logJson, recorderService, type Log } from "./service.js";
import { FileStateStore } from "./state.js";

const T0 = 1_000_000;
const API_TOKEN = "e".repeat(40);
const SESSION = "secret-session-cookie";
const JOB: RecordingJob = {
  meetUrl: "https://meet.google.com/abc-defg-hij",
  authState: `{"cookies":[{"name":"SID","value":"${SESSION}"}]}`,
  sampleRate: 24_000,
  segmentSamples: 7_200_000,
  admitTimeoutMs: 15 * 60_000,
  aloneTimeoutMs: 3 * 60_000,
  maxDurationMs: 240 * 60_000,
};
const SETTINGS: RunnerSettings = { image: "everymeet-meet-runner:local", network: "meet-runners", callbackOrigin: "http://meet-recorder:8789" };

const daemons: Awaited<ReturnType<typeof fakeDockerDaemon>>[] = [];
after(() => Promise.all(daemons.map((d) => d.close())));

/** Waits for something the service does in the background over the fake daemon's socket. */
async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  assert.fail(`timed out waiting until ${what}`);
}

interface HarnessOptions {
  dir?: string;
  daemon?: Awaited<ReturnType<typeof fakeDockerDaemon>>;
  clock?: FakeClock;
  maxConcurrent?: number;
  log?: Log;
}

/** A recorder service over a fake Docker daemon, a fake bucket and a fake clock, with its state in a temp folder. */
async function harness(o: HarnessOptions = {}) {
  const daemon = o.daemon ?? (await fakeDockerDaemon());
  if (!o.daemon) daemons.push(daemon);
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "meet-service-"));
  const clock = o.clock ?? fakeClock(T0);
  const bucket = new Map<string, number>();
  const control = { failPuts: false };
  const service = recorderService({
    store: await FileStateStore.open(dir),
    engine: dockerEngine(daemon.socketPath),
    runner: SETTINGS,
    putObject: async (key, body) => {
      if (control.failPuts) throw new Error("bucket unavailable");
      bucket.set(key, body.byteLength);
    },
    clock,
    apiToken: API_TOKEN,
    maxConcurrent: o.maxConcurrent ?? 2,
    log: o.log ?? (() => {}),
  });
  await service.boot();
  const container = (id: string) => daemon.containers.get(`everymeet-recording-${id}`);
  const tokenOf = (id: string) => container(id)!.config.Env.find((e: string) => e.startsWith("CALLBACK_TOKEN=")).slice("CALLBACK_TOKEN=".length) as string;
  const api = (path: string, init: RequestInit = {}) =>
    service.api(new Request(`http://meet-recorder:8788${path}`, { ...init, headers: { authorization: `Bearer ${API_TOKEN}`, ...init.headers } }));
  const start = (id: string, job: unknown = JOB) => api(`/recordings/${id}`, { method: "POST", body: JSON.stringify(job) });
  const status = async (id: string) => (await api(`/recordings/${id}`)).json();
  const cb = (id: string, path: string, init: RequestInit = {}, token = tokenOf(id)) =>
    service.callback(new Request(`http://meet-recorder:8789/callback/${id}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } }));
  const event = async (id: string, e: object) => (await cb(id, "/event", { method: "POST", body: JSON.stringify(e) })).json();
  const running = (id: string) => until(() => container(id)?.state === "running", `${id} runs`);
  const removed = (id: string) => until(() => !container(id), `${id} is removed`);
  return { service, daemon, dir, clock, bucket, control, container, tokenOf, api, start, status, cb, event, running, removed };
}

test("a recording runs end to end: the runner fetches its job, reports, uploads to the bucket, and its container goes after it exits", async () => {
  const h = await harness();
  assert.equal((await h.start("rec1")).status, 202);
  await h.running("rec1");
  assert.deepEqual(await (await h.cb("rec1", "/job")).json(), JOB);
  assert.deepEqual(await h.event("rec1", { type: "joining" }), { stop: false });
  await h.event("rec1", { type: "recording", captureStartedAt: T0, consentPosted: true });
  await h.event("rec1", { type: "heartbeat", participants: 3 });
  const put = await h.cb("rec1", "/segments/0", { method: "PUT", headers: { "x-samples": "240000" }, body: new Uint8Array(9) });
  assert.equal(put.status, 204);
  assert.equal(h.bucket.get("meetings/rec1/segments/meet/0000.flac"), 9);
  assert.deepEqual(await h.status("rec1"), { state: "recording", captureStartedAt: T0, consentPosted: true, segments: [{ index: 0, samples: 240_000 }], participants: 2 });
  assert.equal((await h.api("/recordings/rec1/stop", { method: "POST" })).status, 202);
  assert.deepEqual(await h.event("rec1", { type: "heartbeat" }), { stop: true });
  assert.deepEqual(await h.event("rec1", { type: "ended", reason: "stopped", leftCleanly: true }), { stop: true });
  h.daemon.exit("everymeet-recording-rec1", 0);
  await h.removed("rec1");
  assert.deepEqual((await h.status("rec1")).end, { reason: "stopped", leftCleanly: true });
});

test("the job is handed out once: asking again answers 410 and fails the recording", async () => {
  const h = await harness();
  await h.start("rec1");
  await h.running("rec1");
  assert.equal((await h.cb("rec1", "/job")).status, 200);
  assert.equal((await h.cb("rec1", "/job")).status, 410);
  assert.deepEqual((await h.status("rec1")).end, { reason: "crashed", detail: "the runner asked for a job this recorder no longer holds", leftCleanly: false });
  await h.removed("rec1");
});

test("a runner that does not fetch its job within 2 minutes fails the recording, and its container and job go", async () => {
  const h = await harness();
  await h.start("rec1");
  await h.running("rec1");
  h.clock.advance(JOB_FETCH_TIMEOUT_MS);
  await until(() => !h.container("rec1"), "the container is removed");
  assert.deepEqual((await h.status("rec1")).end, { reason: "crashed", detail: "the runner did not fetch its job", leftCleanly: false });
});

test("a container that exits right after its start ends the recording as crashed and is removed", async () => {
  const h = await harness();
  h.daemon.control.exitOnStart = 1;
  await h.start("rec1");
  await until(() => h.daemon.calls.includes("DELETE /containers/everymeet-recording-rec1"), "the container is removed");
  assert.deepEqual((await h.status("rec1")).end, { reason: "crashed", detail: "runner exited with code 1", leftCleanly: false });
});

test("callbacks need the recording's own token, also after the service restarted", async () => {
  const h = await harness();
  await h.start("rec1");
  await h.start("rec2");
  await h.running("rec1");
  await h.running("rec2");
  const heartbeat = { method: "POST", body: JSON.stringify({ type: "heartbeat" }) };
  assert.equal((await h.cb("rec1", "/event", heartbeat, h.tokenOf("rec2"))).status, 401, "another recording's token");
  assert.equal((await h.cb("rec1", "/event", heartbeat, "")).status, 401);
  assert.equal((await h.cb("nope", "/event", heartbeat, h.tokenOf("rec1"))).status, 401, "an unknown recording");
  assert.equal((await h.cb("rec1", "/job", {}, h.tokenOf("rec2"))).status, 401);

  const restarted = await harness({ dir: h.dir, daemon: h.daemon, clock: h.clock });
  const token = h.tokenOf("rec1");
  assert.equal((await restarted.cb("rec1", "/event", heartbeat, token)).status, 200);
  assert.ok(!readdirSync(h.dir).some((f) => readFileSync(join(h.dir, f), "utf8").includes(token)), "only the token hash is stored");
  assert.equal((await restarted.cb("rec1", "/job", {}, token)).status, 410, "the job lived only in the old process");
  assert.equal((await restarted.status("rec1")).state, "ended");
});

test("ids that could leave the state folder are refused before they reach a file, a container or a route", async () => {
  const h = await harness();
  for (const path of ["/recordings/..%2Fx", "/recordings/..", "/recordings/a.json"]) {
    assert.equal((await h.api(path, { method: "POST", body: JSON.stringify(JOB) })).status, 404, path);
  }
  assert.equal((await h.service.callback(new Request("http://meet-recorder:8789/callback/..%2Fx/event", { method: "POST", body: "{}" }))).status, 404);
  assert.deepEqual(readdirSync(h.dir), []);
  assert.ok(!h.daemon.calls.some((c) => c.startsWith("POST /containers/create")));
});

test("over MAX_CONCURRENT_RECORDINGS a start answers 429 and starts nothing, and an ended recording frees its slot", async () => {
  const h = await harness({ maxConcurrent: 1 });
  assert.equal((await h.start("rec1")).status, 202);
  assert.equal((await h.start("rec1")).status, 409);
  assert.equal((await h.start("rec2")).status, 429);
  await h.running("rec1");
  assert.equal(h.container("rec2"), undefined);
  await h.event("rec1", { type: "ended", reason: "alone", leftCleanly: true });
  assert.equal((await h.start("rec2")).status, 202);
});

test("the engine listener has no runner routes and the runner listener has no engine routes", async () => {
  const h = await harness();
  await h.start("rec1");
  await h.running("rec1");
  assert.equal((await h.api("/callback/rec1/job")).status, 404);
  const asRunner = new Request("http://meet-recorder:8789/recordings/rec1", { headers: { authorization: `Bearer ${API_TOKEN}` } });
  assert.equal((await h.service.callback(asRunner)).status, 404);
  assert.equal((await h.cb("rec1", "/../../recordings/rec1")).status, 404);
});

test("a failed bucket write fails the request so the runner retries, and the segment is listed only once stored", async () => {
  const h = await harness();
  await h.start("rec1");
  await h.running("rec1");
  const upload = () => h.cb("rec1", "/segments/0", { method: "PUT", headers: { "x-samples": "100" }, body: new Uint8Array(3) });
  h.control.failPuts = true;
  await assert.rejects(upload(), /bucket unavailable/);
  assert.deepEqual((await h.status("rec1")).segments, []);
  h.control.failPuts = false;
  assert.equal((await upload()).status, 204);
  assert.deepEqual((await h.status("rec1")).segments, [{ index: 0, samples: 100 }]);
});

test("after a restart, containers without a live recording go, a live recording without a container ends, and a running one is followed again", async () => {
  const h = await harness({ maxConcurrent: 5 });
  for (const id of ["rec1", "rec2", "rec3"]) {
    await h.start(id);
    await h.running(id);
  }
  await h.event("rec3", { type: "ended", reason: "alone", leftCleanly: true });
  h.daemon.containers.delete("everymeet-recording-rec2");
  for (const [name, recording] of [["ghost", "ghost"], ["odd", "../x"]]) {
    h.daemon.containers.set(name, { name, config: { Labels: { [RECORDING_LABEL]: recording } }, state: "running" });
  }

  const restarted = await harness({ dir: h.dir, daemon: h.daemon, clock: h.clock, maxConcurrent: 5 });
  assert.ok(!h.daemon.containers.has("ghost") && !h.daemon.containers.has("odd"), "containers of no recording are removed");
  assert.equal(h.container("rec3"), undefined, "the container of an ended recording is removed");
  assert.deepEqual((await restarted.status("rec2")).end, { reason: "crashed", detail: "runner exited with code -1", leftCleanly: false });
  assert.equal(h.container("rec1")?.state, "running");
  h.daemon.exit("everymeet-recording-rec1", 7);
  await until(() => !h.container("rec1"), "rec1 is removed");
  assert.deepEqual((await restarted.status("rec1")).end, { reason: "crashed", detail: "runner exited with code 7", leftCleanly: false });
});

test("no token, job, session, Authorization header or callback URL reaches the logs over a whole recording", async () => {
  const printed: string[] = [];
  const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of ["log", "error", "warn", "info"] as const) console[name] = (...args: unknown[]) => void printed.push(args.map(String).join(" "));
  let token = "";
  try {
    const h = await harness({ log: logJson });
    assert.equal((await h.api("/recordings/rec0", { method: "POST", body: `{"authState":"${SESSION}"` })).status, 400, "a broken job is refused, not logged");
    await h.start("rec1");
    await h.running("rec1");
    token = h.tokenOf("rec1");
    await h.cb("rec1", "/job");
    await h.event("rec1", { type: "joining" });
    await h.event("rec1", { type: "recording", captureStartedAt: T0, consentPosted: true });
    await h.cb("rec1", "/segments/0", { method: "PUT", headers: { "x-samples": "100" }, body: new Uint8Array(3) });
    await h.cb("rec1", "/job");
    await h.removed("rec1");
  } finally {
    Object.assign(console, originals);
  }
  const all = printed.join("\n");
  assert.ok(all.includes('"event":"ended"'), "the run was logged");
  for (const secret of [token, API_TOKEN, SESSION, JSON.stringify(JOB), "Bearer", "/callback/", "CALLBACK_TOKEN"]) {
    assert.ok(!all.includes(secret), `the logs contain ${secret}`);
  }
});
