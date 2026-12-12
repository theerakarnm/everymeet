import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { RecordingJob } from "../../src/meet/protocol.js";
import { RecorderCore, type RecorderPorts } from "../worker/core.js";
import { handleApi, handleCallback, type RecorderApi, type StartResult, type Store } from "../worker/http.js";
import { AlarmTimers, armStoredAlarms, type Clock } from "./alarms.js";
import { containerName, launchRunner, type DockerEngine, type RunnerSettings } from "./docker-engine.js";
import { parseRecordingId, type RecordingId } from "./recording-id.js";
import type { FileStateStore } from "./state.js";

/** A runner that has not fetched its job by then is not coming; the recording fails and the job is dropped. */
export const JOB_FETCH_TIMEOUT_MS = 2 * 60_000;

export type Log = (entry: Record<string, unknown>) => void;

/** One JSON line per entry; callers never put a token, the job, the bot session or a callback URL in an entry. */
export const logJson: Log = (entry) => console.log(JSON.stringify(entry));

export interface ServiceDeps {
  store: FileStateStore;
  engine: DockerEngine;
  runner: RunnerSettings;
  /** Writes one object to the bucket (S3 PutObject). */
  putObject: Store;
  clock: Clock;
  /** The engine's MEET_RECORDER_TOKEN. */
  apiToken: string;
  maxConcurrent: number;
  log: Log;
}

export interface RecorderService {
  /** The engine side: /recordings/* with the shared bearer token. */
  api(request: Request): Promise<Response>;
  /** The runner side: /callback/<id>/* with the recording's own token. */
  callback(request: Request): Promise<Response>;
  /** Re-attaches to what survived a restart and cleans up what did not. */
  boot(): Promise<void>;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Both sides are sha256 hex, so they always have the same length. */
const tokenMatches = (authorization: string | null, tokenHash: string): boolean =>
  timingSafeEqual(Buffer.from(sha256((authorization ?? "").replace(/^Bearer /, ""))), Buffer.from(tokenHash));

/**
 * The recorder HTTP contract of the Cloudflare Worker, served from a Docker host: the same RecorderCore and HTTP
 * handlers, with a state file, a timer and a runner container per recording.
 */
export function recorderService(d: ServiceDeps): RecorderService {
  /** Jobs waiting for their runner, in memory only: they hold the bot account session. */
  const jobs = new Map<RecordingId, { job: RecordingJob; cancel: () => void }>();
  const timers = new AlarmTimers(d.clock, (id) => track(id, coreOf(id)?.alarm()));

  /** Work nobody awaits still has its failure logged. */
  const track = (id: RecordingId, task: Promise<void> | undefined) =>
    void task?.catch((err: unknown) => d.log({ id, event: "task failed", error: messageOf(err) }));

  const dropJob = (id: RecordingId) => {
    jobs.get(id)?.cancel();
    jobs.delete(id);
  };

  const holdJob = (id: RecordingId, job: RecordingJob) => {
    const cancel = d.clock.after(JOB_FETCH_TIMEOUT_MS, () => {
      if (!jobs.delete(id)) return;
      track(id, coreOf(id)?.fail("the runner did not fetch its job"));
    });
    jobs.set(id, { job, cancel });
  };

  /** The runner's exit ends the recording (if it did not report the end) and removes the container. */
  const follow = (id: RecordingId, exited: Promise<number>) =>
    void exited.then(
      (code) => track(id, coreOf(id)?.runnerExited(code)),
      // The watchdog and the alarms still end and remove it.
      (err: unknown) => d.log({ id, event: "lost the container wait", error: messageOf(err) }),
    );

  /** `token` is known only while the recording starts; afterwards only its hash is stored. */
  function core(id: RecordingId, tokenHash: string, token?: string): RecorderCore {
    const ports: RecorderPorts = {
      load: async () => d.store.get(id)?.record,
      save: (record) => d.store.put(id, { ...d.store.get(id), record, tokenHash }),
      clear: async () => {
        timers.cancel(id);
        await d.store.delete(id);
      },
      setAlarm: async (at) => {
        const stored = d.store.get(id);
        if (!stored) throw new Error("alarm for a recording without state");
        timers.set(id, at);
        await d.store.put(id, { ...stored, alarmAt: at });
      },
      launch: async (_id, job) => {
        if (token === undefined) throw new Error("a runner starts only with its recording");
        holdJob(id, job);
        try {
          follow(id, (await launchRunner(d.engine, d.runner, id, token)).exited);
        } catch (err) {
          dropJob(id);
          throw err;
        }
      },
      background: (task) => track(id, task),
      destroy: async () => {
        dropJob(id);
        await d.engine.removeContainer(containerName(id));
      },
      now: () => d.clock.now(),
      log: d.log,
    };
    return new RecorderCore(ports);
  }

  const coreOf = (id: RecordingId): RecorderCore | undefined => {
    const stored = d.store.get(id);
    return stored && core(id, stored.tokenHash);
  };

  const live = () => d.store.all().filter((e) => e.stored.record.state !== "ended");

  /** handleApi checked the id; the check here is what makes it a RecordingId. */
  const recorderFor = (raw: string): RecorderApi => {
    const id = parseRecordingId(raw);
    if (!id) throw new Error("recording id passed the HTTP check but not the id rule");
    const existing = () => coreOf(id);
    return {
      // The store answers from memory, so the checks and the core's first save run without yielding to another start.
      start: async (_id, job): Promise<StartResult> => {
        if (d.store.get(id)) return "exists";
        if (live().length >= d.maxConcurrent) return "busy";
        const token = randomBytes(32).toString("base64url");
        return core(id, sha256(token), token).start(id, job);
      },
      status: async () => existing()?.status(),
      stop: async () => (await existing()?.stop()) ?? false,
      event: async (e) => existing()?.event(e) ?? { stop: true },
      segmentStored: async (index, samples) => existing()?.segmentStored(index, samples),
    };
  };

  /** A job goes out once; asking again means the runner lost it, and nothing else can hand it out again. */
  async function giveJob(id: RecordingId): Promise<Response> {
    const held = jobs.get(id);
    if (held) {
      dropJob(id);
      return Response.json(held.job);
    }
    await coreOf(id)?.fail("the runner asked for a job this recorder no longer holds");
    return new Response("gone", { status: 410 });
  }

  async function callback(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const [, root, rawId, ...rest] = url.pathname.split("/");
    const id = root === "callback" ? parseRecordingId(rawId ?? "") : undefined;
    if (!id) return new Response("not found", { status: 404 });
    const stored = d.store.get(id);
    if (!stored || !tokenMatches(request.headers.get("authorization"), stored.tokenHash)) {
      return new Response("unauthorized", { status: 401 });
    }
    const path = `/${rest.join("/")}`;
    if (request.method === "GET" && path === "/job") return giveJob(id);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    const inner = new Request(new URL(path, url.origin), { method: request.method, headers: request.headers, body });
    return handleCallback(inner, id, recorderFor(id), d.putObject);
  }

  async function boot(): Promise<void> {
    const containers = await d.engine.listRecordingContainers();
    const followed = new Set<RecordingId>();
    for (const c of containers) {
      const id = parseRecordingId(c.recordingId);
      const stored = id && d.store.get(id);
      if (!id || !stored || stored.record.state === "ended") {
        d.log({ event: "removing a leftover container", containerId: c.containerId });
        await d.engine.removeContainer(c.containerId);
        continue;
      }
      // "not-running" answers at once for a container that exited while the service was down.
      follow(id, (await d.engine.waitContainer(containerName(id), "not-running")).exited);
      followed.add(id);
    }
    for (const { id } of live()) {
      if (!followed.has(id)) await coreOf(id)?.runnerExited(-1);
    }
    armStoredAlarms(d.store, timers);
  }

  return { api: (request) => handleApi(request, d.apiToken, recorderFor), callback, boot };
}
