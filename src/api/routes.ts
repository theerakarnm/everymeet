import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { config } from "../config.js";
import { parseMeetUrl } from "../meet/meet-url.js";
import { RecorderBusy } from "../meet/recorder-client.js";
import { activeSessions, DiscordRefused, type DiscordRefusal, type MeetingSession, type StartDiscord } from "../recorder/session.js";
import { activeMeets, LONGEST_MEET_MS, MeetRefused, type MeetSession, type StartMeet } from "../meet/session.js";
import { transcriptEntrySchema, type TranscriptEntry } from "../pipeline/transcribe.js";
import { listPrefix } from "../pipeline/usage.js";
import { artifactsOf } from "../storage/artifacts.js";
import { keys } from "../storage/keys.js";
import { apiOwnerOf, loadLocal, loadRemote, type ApiOwner, type Manifest } from "../storage/manifest.js";
import { deleteObject, getText, listKeys, listObjects, presign, putText, putTextIfAbsent } from "../storage/r2.js";
import { pLimit } from "../util/limit.js";
import { logger } from "../util/log.js";
import { newSessionId, SESSION_ID_RE } from "../util/pin.js";
import { clientIp } from "../web/client-ip.js";
import { RateLimit } from "../web/rate-limit.js";
import { findClient } from "./clients.js";
import { StorageUnavailable } from "./owner-index.js";
import {
  bodyHash,
  claimIdempotencyKey,
  claimKey,
  releaseIdempotencyKey,
  retakeIdempotencyKey,
  STALE_CLAIM_MS,
  validIdempotencyKey,
  type ClaimOutcome,
} from "./idempotency.js";
import { optionFields, type RecordingOptions } from "./options.js";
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

/** Discord ids are snowflakes: 17 to 20 digits. */
const snowflake = z.string().regex(/^\d{17,20}$/, "must be a Discord id (17 to 20 digits)");

/** What every start takes, whatever the platform. */
const commonFields = {
  title: z.string().trim().min(1).max(200).optional(),
  ownerId: z.string().regex(OWNER_RE),
  metadata: z
    .record(z.string().max(40), z.string().max(500))
    .refine((m) => Object.keys(m).length <= 20, "at most 20 entries")
    .default({}),
  webhookUrl: z.string().max(2000).optional(),
  ...optionFields,
};

/** A body without platform is a Google Meet start, as before platforms existed. */
const withDefaultPlatform = (body: unknown) =>
  body !== null && typeof body === "object" && !Array.isArray(body) && !("platform" in body) ? { ...body, platform: "meet" } : body;

const startBody = z.preprocess(
  withDefaultPlatform,
  z.discriminatedUnion("platform", [
    z.strictObject({ platform: z.literal("meet"), meetUrl: z.string().max(300), ...commonFields }),
    z.strictObject({ platform: z.literal("discord"), guildId: snowflake, channelId: snowflake, ...commonFields }),
  ]),
);
type StartBody = z.infer<typeof startBody>;

/** How the API starts recordings; a platform this engine does not run is left out. */
export interface ApiDeps {
  startMeet?: StartMeet;
  startDiscord?: StartDiscord;
}

/** A recording in progress in this process, on either platform. */
type LiveRecording = MeetSession | MeetingSession;

export const fail = (c: Context, status: ContentfulStatusCode, code: string, message: string) => c.json({ error: { code, message } }, status);

/**
 * The caller's own recording, Meet or Discord: the live session first, else the local, else the stored manifest.
 * Other clients' recordings and recordings not started over the API are not found.
 */
export async function findRecording(client: string, id: string): Promise<{ m: Manifest; api: ApiOwner; live?: LiveRecording } | undefined> {
  if (!SESSION_ID_RE.test(id)) return undefined;
  const live: LiveRecording | undefined = [...activeMeets.values(), ...activeSessions.values()].find((s) => s.id === id);
  const m = live?.manifest ?? loadLocal(id) ?? (await loadRemote(id));
  const api = m && apiOwnerOf(m);
  if (!m || api?.client !== client) return undefined;
  return { m, api, live };
}

/** The options a start request asked for, with the engine's duration limit filled in. */
type OptionFields = "language" | "summaryLevel" | "summaryInstructions" | "consentMessage" | "maxDurationMin";

function recordingOptions(b: Pick<StartBody, OptionFields>): RecordingOptions {
  return {
    language: b.language,
    summaryLevel: b.summaryLevel,
    ...(b.summaryInstructions === undefined ? {} : { summaryInstructions: b.summaryInstructions }),
    ...(b.consentMessage === undefined ? {} : { consentMessage: b.consentMessage }),
    maxDurationMin: b.maxDurationMin ?? config().MEET_MAX_DURATION_MIN,
  };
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

/** The storage calls of an Idempotency-Key claim. */
const claimStorage = { putText, putTextIfAbsent, getText, deleteObject };

type StartTarget = { plan: (id: string, api: ApiOwner) => StartPlan } | { status: ContentfulStatusCode; error: string; message: string };

/** What a start body asks to record, checked before anything is written: the platform must run here, a Meet link must parse. */
function startTarget(deps: ApiDeps, b: StartBody): StartTarget {
  const unavailable = (name: string) => ({ status: 400 as const, error: "platform_unavailable", message: `This engine does not record ${name}.` });
  if (b.platform === "discord") {
    const { startDiscord } = deps;
    if (!startDiscord) return unavailable("Discord");
    return {
      plan: (id, api) => ({
        start: () => startDiscord(id, { guildId: b.guildId, channelId: b.channelId, title: b.title, api }),
        running: () => activeSessions.get(b.guildId),
        place: "This Discord server",
      }),
    };
  }
  const { startMeet } = deps;
  if (!startMeet) return unavailable("Google Meet");
  const meet = parseMeetUrl(b.meetUrl);
  if (!meet) return { status: 400, error: "invalid_meet_url", message: "meetUrl is not a Google Meet link like https://meet.google.com/abc-defg-hij." };
  return {
    plan: (id, api) => ({
      start: () => startMeet(id, { ...meet, title: b.title ?? `Google Meet ${meet.code}`, trigger: "api", api }),
      running: () => activeMeets.get(meet.code),
      place: "This Google Meet call",
    }),
  };
}

/** One start: how to run it, and what already records the same call or server. */
interface StartPlan {
  start: () => Promise<LiveRecording>;
  running: () => LiveRecording | undefined;
  /** For the 409 message: "This Google Meet call" or "This Discord server". */
  place: string;
}

/** Why a Discord start was refused, as the API answers it; already_recording is answered like Meet's. */
const DISCORD_REFUSALS: Record<Exclude<DiscordRefusal, "already_recording">, { status: ContentfulStatusCode; message: string }> = {
  guild_not_found: { status: 404, message: "The bot is not in this Discord server; invite it first." },
  channel_not_found: { status: 404, message: "This Discord server has no channel with this channelId that the bot can see." },
  not_voice_channel: { status: 400, message: "channelId is not a voice channel." },
  missing_permissions: { status: 400, message: "The bot may not view or connect to this voice channel." },
};

/** Starts a recording and answers 201, or answers why it could not start. */
async function startAnswer(c: Context<ApiEnv>, client: string, plan: StartPlan): Promise<Response> {
  let s: LiveRecording;
  try {
    s = await plan.start();
  } catch (err) {
    const already = (err instanceof MeetRefused || err instanceof DiscordRefused) && err.reason === "already_recording";
    if (already) {
      // Only the client that runs it learns its id.
      const running = plan.running();
      const own = running && apiOwnerOf(running.manifest)?.client === client ? running.id : undefined;
      return c.json({ error: { code: "already_recording", message: `${plan.place} is already being recorded.`, ...(own ? { recordingId: own } : {}) } }, 409);
    }
    if (err instanceof DiscordRefused && err.reason !== "already_recording") {
      const refusal = DISCORD_REFUSALS[err.reason];
      return fail(c, refusal.status, err.reason, refusal.message);
    }
    if (err instanceof StorageUnavailable) {
      log.error(`API client ${client} could not start a recording`, err);
      c.header("Retry-After", "60");
      return fail(c, 503, "storage_unavailable", "The storage is not reachable, so no recording was started; try again.");
    }
    if (err instanceof MeetRefused) {
      c.header("Retry-After", "60");
      return fail(c, 503, "busy", `At most ${config().MAX_CONCURRENT_RECORDINGS} Google Meet recordings run at once.`);
    }
    if (err instanceof RecorderBusy) {
      c.header("Retry-After", "60");
      return fail(c, 503, "busy", "The Google Meet recorder has no free slot; try again.");
    }
    log.error(`API client ${client} could not start a recording`, err);
    c.header("Retry-After", "60");
    return fail(c, 503, "recorder_unavailable", "The recorder could not be started; try again.");
  }
  log.info(`API client ${client} started ${s.id} for owner ${apiOwnerOf(s.manifest)?.ownerId}`);
  c.header("Location", `/api/v1/recordings/${s.id}`);
  return c.json(recordingView(s.manifest, s), 201);
}

/** What became of the earlier start that holds an Idempotency-Key. */
type EarlierStart =
  | { kind: "recording"; found: NonNullable<Awaited<ReturnType<typeof findRecording>>> }
  | { kind: "deleted" }
  /** No manifest yet, but the start may still be running. */
  | { kind: "starting" }
  /** No manifest long after the claim: the engine stopped between the claim and the start, or could not give the key back. */
  | { kind: "never_ran" };

/** Whether the caller's recording `id` of `ownerId` was deleted after `since`: a delete leaves its usage tombstone. */
async function wasDeleted(client: string, ownerId: string, id: string, since: number): Promise<boolean> {
  let cursor: string | undefined;
  do {
    const page = await listKeys(keys.usageTombstonePrefix(client, ownerId), 1000, cursor);
    for (const entry of page.keys.map(keys.usageTombstoneEntry)) {
      if (entry.id === id) return true;
      // Newest end first: the rest ended before the claim, so none is this recording.
      if (entry.endedAt < since) return false;
    }
    cursor = page.cursor;
  } while (cursor);
  return false;
}

/** Looks up the recording an earlier start with the same key and body named; the same body means the same ownerId. */
async function earlierStart(client: string, ownerId: string, claim: { recordingId: string; createdAt: number }, now: number): Promise<EarlierStart> {
  const found = await findRecording(client, claim.recordingId);
  if (found) return { kind: "recording", found };
  if (await wasDeleted(client, ownerId, claim.recordingId, claim.createdAt)) return { kind: "deleted" };
  return now - claim.createdAt < STALE_CLAIM_MS ? { kind: "starting" } : { kind: "never_ran" };
}

/** The answer to a start whose Idempotency-Key an earlier start with the same body holds. */
function replay(c: Context<ApiEnv>, earlier: Exclude<EarlierStart, { kind: "never_ran" }>): Response {
  switch (earlier.kind) {
    case "starting":
      return fail(c, 409, "in_progress", "A start with this Idempotency-Key is still running; ask again in a moment.");
    case "deleted":
      return fail(c, 404, "not_found", "The recording that this Idempotency-Key started no longer exists.");
    case "recording": {
      const { m, live } = earlier.found;
      c.header("Idempotent-Replayed", "true");
      c.header("Location", `/api/v1/recordings/${m.id}`);
      return c.json(recordingView(m, live), 200);
    }
    default: {
      const unreachable: never = earlier;
      throw new Error(`Unhandled earlier start: ${String(unreachable)}`);
    }
  }
}

/** /api/v1: Bearer API keys, per-client rate limits, JSON in and out (docs/api.md). */
export function apiRoutes(deps: ApiDeps): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const perClient = new RateLimit(config().API_RATE_LIMIT_PER_MIN, 60_000);
  const badKeysPerIp = new RateLimit(30, 60_000);

  // Before the key check: AGPL section 13 offers the source to every user of the API.
  app.get("/source", (c) => c.json({ license: "AGPL-3.0-only", sourceCodeUrl: config().SOURCE_CODE_URL }));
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

  /** Keys (as stored) whose start in this process holds the claim and has not answered yet. */
  const claimedStarts = new Set<string>();

  app.post("/recordings", async (c) => {
    const client = c.get("client");
    const idempotencyKey = c.req.header("idempotency-key");
    if (idempotencyKey !== undefined && !validIdempotencyKey(idempotencyKey)) {
      return fail(c, 400, "invalid_request", "Idempotency-Key must be 1 to 255 printable ASCII characters.");
    }
    const parsed = startBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return fail(c, 400, "invalid_request", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    }
    const b = parsed.data;
    const target = startTarget(deps, b);
    if ("error" in target) return fail(c, target.status, target.error, target.message);
    const hook = resolveWebhookUrl(b.webhookUrl, config());
    if ("error" in hook) {
      return fail(c, 400, hook.error, "webhookUrl must be https (http only on localhost) on WEBHOOK_URL's origin or one in WEBHOOK_ALLOWED_ORIGINS.");
    }
    // A failed recording notice reaches the caller only by webhook, so a start must have somewhere to send it.
    if (!hook.url) {
      return fail(c, 400, "invalid_request", "A start needs a webhook URL: send webhookUrl, or set WEBHOOK_URL on the engine.");
    }
    // The id comes first: an Idempotency-Key claim names the recording before it starts.
    const id = newSessionId();
    const plan = target.plan(id, { client, ownerId: b.ownerId, metadata: b.metadata, webhookUrl: hook.url, options: recordingOptions(b) });
    const start = () => startAnswer(c, client, plan);
    if (idempotencyKey === undefined) return start();

    const storageKey = claimKey(client, idempotencyKey);
    const hash = bodyHash(b);
    const storageUnavailable = (err: unknown) => {
      log.error(`API client ${client} could not claim an Idempotency-Key`, err);
      c.header("Retry-After", "60");
      return fail(c, 503, "storage_unavailable", "The storage is not reachable, so no recording was started; try again.");
    };
    let outcome: ClaimOutcome;
    try {
      outcome = await claimIdempotencyKey(claimStorage, storageKey, hash, id, Date.now());
    } catch (err) {
      return storageUnavailable(err);
    }
    if (outcome.kind === "reused") {
      return fail(c, 422, "idempotency_key_reused", "This Idempotency-Key was used with a different body in the last 24 hours.");
    }
    if (outcome.kind === "replay") {
      let earlier: EarlierStart = { kind: "starting" };
      if (!claimedStarts.has(storageKey)) {
        try {
          earlier = await earlierStart(client, b.ownerId, outcome, Date.now());
        } catch (err) {
          return storageUnavailable(err);
        }
      }
      if (earlier.kind !== "never_ran") return replay(c, earlier);
      // Checked again after the reads: of two retries of a start that never ran, only the first takes the key over.
      if (claimedStarts.has(storageKey)) return replay(c, { kind: "starting" });
    }
    claimedStarts.add(storageKey);
    try {
      if (outcome.kind === "replay") {
        try {
          await retakeIdempotencyKey(claimStorage, storageKey, hash, id, Date.now());
        } catch (err) {
          return storageUnavailable(err);
        }
      }
      const res = await start();
      if (res.status !== 201) await releaseIdempotencyKey(claimStorage, storageKey);
      return res;
    } finally {
      claimedStarts.delete(storageKey);
    }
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
      await r.live.requestStop("หยุดผ่าน API");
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

  app.all("*", (c) => fail(c, 404, "not_found", "No such endpoint."));
  // A mounted sub-app's onError handles its own routes, so API failures keep the JSON error shape.
  app.onError((err, c) => {
    log.error("API request failed", err);
    return fail(c, 500, "internal_error", "Something went wrong; try again.");
  });
  return app;
}
