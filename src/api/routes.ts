import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { config } from "../config.js";
import { parseMeetUrl } from "../meet/meet-url.js";
import { activeMeets, LONGEST_MEET_MS, MAX_MEET_RECORDINGS, MeetRefused, StorageUnavailable, type MeetSession, type StartMeet } from "../meet/session.js";
import { transcriptEntrySchema, type TranscriptEntry } from "../pipeline/transcribe.js";
import { listPrefix } from "../pipeline/usage.js";
import { artifactsOf } from "../storage/artifacts.js";
import { keys } from "../storage/keys.js";
import { loadLocal, loadRemote, saveLocal, saveRemote, type ApiOwner, type MeetManifest } from "../storage/manifest.js";
import { deleteObject, getText, listKeys, listObjects, presign, putText } from "../storage/r2.js";
import { pLimit } from "../util/limit.js";
import { logger } from "../util/log.js";
import { generatePin, hashPin, SESSION_ID_RE } from "../util/pin.js";
import { clientIp } from "../web/client-ip.js";
import { forgetManifest } from "../web/manifest-cache.js";
import { RateLimit } from "../web/rate-limit.js";
import { findClient } from "./clients.js";
import { deleteRecording } from "./delete.js";
import { recordingView, type RecordingView } from "./events.js";
import { sumUsage, usageTombstoneSchema, type CountedRecording, type UsageTombstone, type UsageWindow } from "./usage.js";
import { resolveWebhookUrl } from "./webhook-url.js";

const log = logger("api");
const PAGE = 50;
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const OWNER_REQUIRED = "ownerId is required: 1-128 of A-Z a-z 0-9 . _ -, starting with a letter or digit.";
const MAX_USAGE_WINDOW_MS = 366 * 24 * 3_600_000;
/** Most recordings of one owner that one /usage request reads; each costs a storage read. */
export const MAX_USAGE_SCAN = 5000;
const instant = z.iso.datetime({ offset: true });

export type ApiEnv = { Variables: { client: string } };

const startBody = z.strictObject({
  meetUrl: z.string().max(300),
  title: z.string().trim().min(1).max(200).optional(),
  ownerId: z.string().regex(OWNER_RE),
  metadata: z
    .record(z.string().max(40), z.string().max(500))
    .refine((m) => Object.keys(m).length <= 20, "at most 20 entries")
    .default({}),
  delivery: z.discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("email"), starter: z.email(), recipients: z.array(z.email()).max(50).default([]) }),
    z.strictObject({ mode: z.literal("webhook") }),
  ]),
  webhookUrl: z.string().max(2000).optional(),
});

export const fail = (c: Context, status: ContentfulStatusCode, code: string, message: string) => c.json({ error: { code, message } }, status);

/** The caller's own Meet recording: the live session first, else the local, else the R2 manifest. Other clients' and Discord recordings are not found. */
export async function findRecording(client: string, id: string): Promise<{ m: MeetManifest; api: ApiOwner; live?: MeetSession } | undefined> {
  if (!SESSION_ID_RE.test(id)) return undefined;
  const live = [...activeMeets.values()].find((s) => s.id === id);
  const m = live?.manifest ?? loadLocal(id) ?? (await loadRemote(id));
  const api = m?.meet?.api;
  if (!m?.meet || api?.client !== client) return undefined;
  return { m, api, live };
}

class UsageScanTooLarge extends Error {}

/**
 * The caller's recordings of `ownerId` that could have ended in `w`. The owner index is newest first and holds
 * each start request time, so the walk skips later starts and stops at starts too old to end in `w`.
 */
async function ownerRecordingsAround(client: string, ownerId: string, w: UsageWindow): Promise<RecordingView[]> {
  const earliest = w.from - LONGEST_MEET_MS;
  const ids: string[] = [];
  let cursor: string | undefined;
  let pastWindow = false;
  do {
    const page = await listKeys(keys.ownerPrefix(client, ownerId), 1000, cursor);
    for (const { startedAt, id } of page.keys.map(keys.ownerIndexEntry)) {
      if (startedAt < earliest) pastWindow = true;
      else if (startedAt < w.to) ids.push(id);
    }
    if (ids.length > MAX_USAGE_SCAN) throw new UsageScanTooLarge();
    cursor = page.cursor;
  } while (cursor && !pastWindow);
  const load = pLimit(8);
  const found = await Promise.all(ids.map((id) => load(() => findRecording(client, id))));
  return found.filter((r) => r !== undefined).map((r) => recordingView(r.m, r.live));
}

/** The usage tombstones of the caller's deleted recordings of `ownerId` that ended in `w`; at most `budget` are read. */
async function deletedRecordingsIn(client: string, ownerId: string, w: UsageWindow, budget: number): Promise<UsageTombstone[]> {
  const inWindow: string[] = [];
  let cursor: string | undefined;
  let pastWindow = false;
  do {
    const page = await listKeys(keys.usageTombstonePrefix(client, ownerId), 1000, cursor);
    for (const key of page.keys) {
      const { endedAt } = keys.usageTombstoneEntry(key);
      // Newest end first: every later key ended before the window too.
      if (endedAt < w.from) {
        pastWindow = true;
        break;
      }
      if (endedAt < w.to) inWindow.push(key);
    }
    if (inWindow.length > budget) throw new UsageScanTooLarge();
    cursor = page.cursor;
  } while (cursor && !pastWindow);
  const load = pLimit(8);
  const bodies = await Promise.all(inWindow.map((key) => load(async () => ({ key, body: await getText(key) }))));
  return bodies.flatMap(({ key, body }) => (body === undefined ? [] : readTombstone(key, body)));
}

/** An unreadable tombstone is skipped so /usage still answers; an error, because the totals then count too little. */
function readTombstone(key: string, body: string): UsageTombstone[] {
  const parsed = parseStored(usageTombstoneSchema, body);
  if ("data" in parsed) return [parsed.data];
  log.error(`usage tombstone ${key} skipped: ${parsed.problem}`);
  return [];
}

/** A corrupt transcript.json must not hide the summaries and audio, so it answers null. */
function readTranscript(id: string, body: string): TranscriptEntry[] | null {
  const parsed = parseStored(z.array(transcriptEntrySchema), body);
  if ("data" in parsed) return parsed.data;
  log.warn(`transcript.json of ${id} is unreadable, answering transcript null: ${parsed.problem}`);
  return null;
}

/** A stored JSON body checked against `schema`; the problem names failing paths only, because a body or a JSON.parse message can hold stored data. */
function parseStored<T>(schema: z.ZodType<T>, body: string): { data: T } | { problem: string } {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { problem: "not valid JSON" };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { data: parsed.data };
  return { problem: `invalid at ${parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}` };
}

/** Kept and deleted recordings of `ownerId` for /usage; a delete that failed halfway left both, and counts once. */
async function usageRecordings(client: string, ownerId: string, w: UsageWindow): Promise<CountedRecording[]> {
  const kept = await ownerRecordingsAround(client, ownerId, w);
  const keptIds = new Set(kept.map((r) => r.id));
  const deleted = await deletedRecordingsIn(client, ownerId, w, MAX_USAGE_SCAN - kept.length);
  return [...kept, ...deleted.filter((t) => !keptIds.has(t.id))];
}

/** /api/v1: Bearer API keys, per-client rate limits, JSON in and out (docs/api.md). */
export function apiRoutes(deps: { startMeet: StartMeet }): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const perClient = new RateLimit(config().API_RATE_LIMIT_PER_MIN, 60_000);
  const badKeysPerIp = new RateLimit(30, 60_000);

  app.use("*", bodyLimit({ maxSize: 16 * 1024, onError: (c) => fail(c, 413, "body_too_large", "The request body is larger than 16 KB.") }));
  app.use("*", async (c, next) => {
    const auth = c.req.header("authorization");
    const client = auth?.startsWith("Bearer ") ? findClient(auth.slice(7), config().API_KEYS.keys) : undefined;
    if (!client) {
      if (!badKeysPerIp.take(clientIp(c))) {
        c.header("Retry-After", "60");
        return fail(c, 429, "rate_limited", "Too many requests without a valid API key.");
      }
      c.header("WWW-Authenticate", 'Bearer realm="everymeet"');
      return fail(c, 401, "unauthorized", "A valid API key is required.");
    }
    if (!perClient.take(client)) {
      c.header("Retry-After", "60");
      return fail(c, 429, "rate_limited", `More than ${config().API_RATE_LIMIT_PER_MIN} requests in a minute.`);
    }
    c.set("client", client);
    await next();
  });

  app.post("/recordings", async (c) => {
    const client = c.get("client");
    const parsed = startBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return fail(c, 400, "invalid_request", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    }
    const b = parsed.data;
    const meet = parseMeetUrl(b.meetUrl);
    if (!meet) return fail(c, 400, "invalid_meet_url", "meetUrl is not a Google Meet link like https://meet.google.com/abc-defg-hij.");
    const cfg = config();
    if (b.delivery.mode === "email" && !(cfg.RESEND_API_KEY && cfg.EMAIL_FROM)) {
      return fail(c, 422, "email_not_configured", "This engine has no email sender; use delivery mode webhook.");
    }
    const hook = resolveWebhookUrl(b.webhookUrl, cfg);
    if ("error" in hook) {
      return fail(c, 400, hook.error, "webhookUrl must be https (http only on localhost) on WEBHOOK_URL's origin or one in WEBHOOK_ALLOWED_ORIGINS.");
    }
    if (b.delivery.mode === "webhook" && !hook.url) {
      return fail(c, 400, "webhook_url_required", "Delivery mode webhook needs webhookUrl or a configured WEBHOOK_URL.");
    }
    const email = b.delivery.mode === "email" ? b.delivery : undefined;
    let s: MeetSession;
    try {
      s = await deps.startMeet({
        ...meet,
        title: b.title ?? `Google Meet ${meet.code}`,
        trigger: "api",
        startedBy: email?.starter.toLowerCase(),
        recipients: email?.recipients.map((r) => r.toLowerCase()) ?? [],
        api: { client, ownerId: b.ownerId, metadata: b.metadata, delivery: b.delivery.mode, webhookUrl: hook.url },
      });
    } catch (err) {
      if (err instanceof MeetRefused && err.reason === "already_recording") {
        // Only the client that runs it learns its id.
        const running = activeMeets.get(meet.code);
        const own = running?.manifest.meet.api?.client === client ? running.id : undefined;
        return c.json({ error: { code: "already_recording", message: "This Google Meet call is already being recorded.", ...(own ? { recordingId: own } : {}) } }, 409);
      }
      if (err instanceof StorageUnavailable) {
        log.error(`API client ${client} could not start a recording`, err);
        c.header("Retry-After", "60");
        return fail(c, 503, "storage_unavailable", "The storage is not reachable, so no recording was started; try again.");
      }
      if (err instanceof MeetRefused) {
        c.header("Retry-After", "60");
        return fail(c, 503, "busy", `At most ${MAX_MEET_RECORDINGS} Google Meet recordings run at once.`);
      }
      log.error(`API client ${client} could not start a recording`, err);
      return fail(c, 503, "recorder_unavailable", "The recorder could not be started; try again.");
    }
    log.info(`API client ${client} started ${s.id} for owner ${b.ownerId}`);
    c.header("Location", `/api/v1/recordings/${s.id}`);
    return c.json(recordingView(s.manifest, s), 201);
  });

  app.get("/recordings/:id", async (c) => {
    const r = await findRecording(c.get("client"), c.req.param("id"));
    if (!r) return fail(c, 404, "not_found", "No such recording for this API key.");
    const summary = r.m.status === "done" ? await getText(keys.summaryShort(r.m.id)) : undefined;
    return c.json(recordingView(r.m, r.live, summary));
  });

  /** The finished files: summaries and transcript inline, audio as short-lived links that are never logged. */
  app.get("/recordings/:id/artifacts", async (c) => {
    const r = await findRecording(c.get("client"), c.req.param("id"));
    if (!r) return fail(c, 404, "not_found", "No such recording for this API key.");
    if (r.m.status !== "done") return fail(c, 409, "not_ready", "The minutes are not ready yet; wait for minutes.ready.");
    const id = r.m.id;
    const [summaryFull, summaryShort, transcript, stored] = await Promise.all([
      getText(keys.summaryFull(id)),
      getText(keys.summaryShort(id)),
      getText(keys.transcriptJson(id)),
      listPrefix(listObjects, keys.meetingPrefix(id)),
    ]);
    const ttl = config().ARTIFACT_URL_TTL_SEC;
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    const audio = artifactsOf(keys.meetingPrefix(id), stored).filter((a) => a.contentType.startsWith("audio/"));
    return c.json({
      id,
      summaryFull: summaryFull ?? null,
      summaryShort: summaryShort ?? null,
      // Recordings processed before transcript.json existed have only the text transcript.
      transcript: transcript === undefined ? null : readTranscript(id, transcript),
      audio: await Promise.all(audio.map(async (a) => ({ ...a, url: await presign(keys.meetingPrefix(id) + a.name, a.name, ttl), expiresAt }))),
    });
  });

  app.post("/recordings/:id/stop", async (c) => {
    const r = await findRecording(c.get("client"), c.req.param("id"));
    if (!r) return fail(c, 404, "not_found", "No such recording for this API key.");
    if (!r.live) return fail(c, 409, "not_recording", "The recording has already ended.");
    try {
      await r.live.end("หยุดผ่าน API");
    } catch (err) {
      log.warn(`API client ${c.get("client")} could not stop ${r.m.id}`, err);
      return fail(c, 503, "recorder_unavailable", "The recorder could not be reached; it stops by itself when the call empties or reaches its time limit.");
    }
    return c.json(recordingView(r.m, r.live), 202);
  });

  app.get("/recordings", async (c) => {
    const client = c.get("client");
    const ownerId = c.req.query("ownerId") ?? "";
    if (!OWNER_RE.test(ownerId)) return fail(c, 400, "invalid_request", OWNER_REQUIRED);
    const limit = Math.max(1, Math.min(Number(c.req.query("limit") ?? PAGE) || PAGE, PAGE));
    const page = await listKeys(keys.ownerPrefix(client, ownerId), limit, c.req.query("cursor"));
    const ids = page.keys.map((k) => k.slice(k.lastIndexOf("/") + 1).slice(14));
    const load = pLimit(8);
    const found = await Promise.all(ids.map((id) => load(() => findRecording(client, id))));
    const items = found.filter((r) => r !== undefined).map((r) => recordingView(r.m, r.live));
    return c.json({ items, ...(page.cursor ? { nextCursor: page.cursor } : {}) });
  });

  /** Usage totals of one owner's final recordings that ended in [from, to). */
  app.get("/usage", async (c) => {
    const client = c.get("client");
    const ownerId = c.req.query("ownerId") ?? "";
    if (!OWNER_RE.test(ownerId)) return fail(c, 400, "invalid_request", OWNER_REQUIRED);
    const from = instant.safeParse(c.req.query("from"));
    const to = instant.safeParse(c.req.query("to"));
    if (!from.success || !to.success) {
      return fail(c, 400, "invalid_request", "from and to are required ISO 8601 instants with a time zone, like 2026-12-01T00:00:00Z; write a + offset as %2B.");
    }
    const w = { from: Date.parse(from.data), to: Date.parse(to.data) };
    if (w.from >= w.to || w.to - w.from > MAX_USAGE_WINDOW_MS) {
      return fail(c, 400, "invalid_request", "from must be before to, and the window at most 366 days.");
    }
    let recordings: CountedRecording[];
    try {
      recordings = await usageRecordings(client, ownerId, w);
    } catch (err) {
      if (!(err instanceof UsageScanTooLarge)) throw err;
      return fail(c, 422, "window_too_large", `This owner has more than ${MAX_USAGE_SCAN} recordings in or near the window; ask for a shorter window.`);
    }
    return c.json({ ownerId, from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString(), ...sumUsage(recordings, w) });
  });

  /** Deletes a final recording's files and owner list entry; /usage keeps only its numbers. */
  app.delete("/recordings/:id", async (c) => {
    const client = c.get("client");
    const r = await findRecording(client, c.req.param("id"));
    if (!r) return fail(c, 404, "not_found", "No such recording for this API key.");
    if (r.live || (r.m.status !== "done" && r.m.status !== "failed")) {
      return fail(c, 409, "recording_active", "The recording is still running or processing; delete it once it is done or failed.");
    }
    await deleteRecording({ listObjects, deleteObject, putText }, r.m, r.api, Date.now());
    log.info(`API client ${client} deleted ${r.m.id}`);
    return c.body(null, 204);
  });

  /** A new PIN for the playback page, returned once; only its hash is stored, and the previous PIN stops working. */
  app.post("/recordings/:id/pin", async (c) => {
    const client = c.get("client");
    const r = await findRecording(client, c.req.param("id"));
    if (!r) return fail(c, 404, "not_found", "No such recording for this API key.");
    if (r.m.status !== "done") return fail(c, 409, "not_ready", "The minutes are not ready yet; wait for minutes.ready.");
    const pin = generatePin();
    r.m.pin = hashPin(pin);
    await saveRemote(r.m);
    if (loadLocal(r.m.id)) saveLocal(r.m); // only when CLEANUP_LOCAL=false kept the folder
    forgetManifest(r.m.id);
    log.info(`API client ${client} issued a new PIN for ${r.m.id}`);
    return c.json({ pin, playbackUrl: `${config().PUBLIC_BASE_URL.replace(/\/$/, "")}/m/${r.m.id}` });
  });

  app.all("*", (c) => fail(c, 404, "not_found", "No such endpoint."));
  // A mounted sub-app's onError handles its own routes, so API failures keep the JSON error shape.
  app.onError((err, c) => {
    log.error("API request failed", err);
    return fail(c, 500, "internal_error", "Something went wrong; try again.");
  });
  return app;
}
