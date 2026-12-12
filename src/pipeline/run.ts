import { rmSync } from "node:fs";
import type { Client } from "discord.js";
import { emitWebhook } from "../api/events.js";
import { config, SAMPLE_RATE, SEGMENT_SAMPLES } from "../config.js";
import { meetingDir, saveEverywhere, saveLocal, unfinishedLocal, type Manifest } from "../storage/manifest.js";
import { artifactsOf } from "../storage/artifacts.js";
import { keys } from "../storage/keys.js";
import { listObjects, putFile, putText } from "../storage/r2.js";
import { pLimit } from "../util/limit.js";
import { logger } from "../util/log.js";
import { markMeetSpeech } from "../meet/speech.js";
import { MeetSession } from "../meet/session.js";
import { buildRawTracks, encodeTracks, mixTracks, totalSamples } from "./assemble.js";
import { transcribeMeeting, transcriptEntries } from "./transcribe.js";
import { fullSummary, noSpeechSummaries, shortSummary } from "./summarize.js";
import { notifyFailure, publishMinutes } from "./publish.js";
import { listPrefix, meterInto, prefixBytes, restartProcessingUsage, speechSecondsOf, totalBytes } from "./usage.js";

const log = logger("pipeline");
/** ffmpeg and transcription are heavy; process at most two meetings at once. */
const queue = pLimit(2);

export function processMeeting(client: Client, m: Manifest): Promise<void> {
  return queue(() => run(client, m));
}

async function run(client: Client, m: Manifest): Promise<void> {
  const started = Date.now();
  log.info(`processing ${m.id}`);
  try {
    m.outputs ??= {};
    // A retry replaces the spend of the attempt before; recorderSeconds belongs to the recorder and is kept.
    const usage = (m.usage = restartProcessingUsage(m.usage, totalSamples(m) / SAMPLE_RATE));
    const meter = meterInto(usage);

    // 0. A Google Meet recording is one mixed track without speech marks; find where people spoke.
    if (m.meet) await markMeetSpeech(m);
    usage.speechSeconds = speechSecondsOf(Object.values(m.participants).flatMap((p) => p.utterances));

    // 1. Audio: per-speaker tracks + one mixed file, all to R2.
    const raw = await buildRawTracks(m);
    // A Meet recording has a single mixed track, which meeting.mp3 already is.
    const tracks = m.meet ? {} : await encodeTracks(raw);
    m.outputs.tracks = {};
    for (const [userId, path] of Object.entries(tracks)) {
      const key = keys.track(m.id, userId);
      await putFile(key, path, "audio/ogg");
      m.outputs.tracks[userId] = key;
    }
    const mixed = await mixTracks(m, raw);
    await putFile(keys.mixed(m.id), mixed, "audio/mpeg");
    m.outputs.mixed = keys.mixed(m.id);
    await saveEverywhere(m);

    // 2. Transcript.
    const t = await transcribeMeeting(m, raw, meter);
    await putText(keys.transcript(m.id), t.text);
    await putText(keys.transcriptJson(m.id), JSON.stringify(transcriptEntries(m, t.lines)), "application/json");
    m.outputs.transcript = keys.transcript(m.id);
    log.info(`${m.id}: ${t.lines.length} lines from ${t.totalChunks} requests (${t.failedChunks} failed) via ${t.modelsUsed.join(", ")}`);

    // 3. Summaries, in the recording's language.
    let full: string;
    let short: string;
    if (t.lines.length === 0) {
      ({ full, short } = noSpeechSummaries(m));
    } else {
      full = (await fullSummary(m, t.text, meter)).text;
      short = (await shortSummary(m, full, meter)).text;
    }
    await putText(keys.summaryFull(m.id), full, "text/markdown; charset=utf-8");
    await putText(keys.summaryShort(m.id), short, "text/markdown; charset=utf-8");
    m.outputs.summaryFull = keys.summaryFull(m.id);
    m.outputs.summaryShort = keys.summaryShort(m.id);

    // Before the minutes go out, so a listing error cannot fail a sent meeting; excludes the manifest's last rewrites.
    // Every artifact is written by now, so this one listing gives both the stored bytes and the artifact list.
    const stored = await listPrefix(listObjects, keys.meetingPrefix(m.id));
    usage.storageBytes = totalBytes(stored);
    const artifacts = artifactsOf(keys.meetingPrefix(m.id), stored);

    // 4. The minutes: posted in Discord for /record; an API recording reports by webhook below.
    if (!m.meet && !m.api) {
      const notes: string[] = [];
      if (m.recovered) notes.push("บอทรีสตาร์ทระหว่างประชุม เสียงช่วงท้ายอาจขาดหายไปบางส่วน");
      if (t.failedChunks > 0) notes.push(`ถอดเสียงไม่สำเร็จ ${t.failedChunks} จาก ${t.totalChunks} ช่วง`);
      m.outputs.postedMessageUrl = await publishMinutes(client, m, {
        shortSummary: short,
        fullSummary: full,
        transcript: t.text,
        note: notes.join(" / ") || undefined,
      });
    }

    m.status = "done";
    await saveEverywhere(m);
    emitWebhook(m, { type: "minutes.ready", summaryShort: short, artifacts });
    log.info(`done ${m.id} in ${Math.round((Date.now() - started) / 1000)}s`);
    if (config().CLEANUP_LOCAL) rmSync(meetingDir(m.id), { recursive: true, force: true });
  } catch (err) {
    log.error(`processing ${m.id} failed`, err);
    m.status = "failed";
    m.error = (err as Error).message;
    // Best effort: a listing error here must not hide why the processing failed.
    if (m.usage) m.usage.storageBytes = await prefixBytes(listObjects, keys.meetingPrefix(m.id)).catch(() => undefined);
    try {
      await saveEverywhere(m);
    } catch {
      saveLocal(m);
    }
    if (!m.meet && !m.api) await notifyFailure(client, m, m.error);
    else emitWebhook(m, { type: "recording.failed" });
  }
}

/**
 * After a crash or restart. Google Meet recordings ran on in the cloud and are re-attached; Discord recordings
 * are closed at their last heartbeat. Meetings that were mid-processing are retried. Meet needs no Discord login,
 * so boot runs "meet" first and "discord" once the client is ready.
 */
export async function recoverUnfinished(client: Client, source: "meet" | "discord"): Promise<void> {
  for (const m of unfinishedLocal()) {
    if ((source === "meet") !== !!m.meet) continue;
    if (m.meet && m.status === "recording") {
      MeetSession.resume(m, (done) => void processMeeting(client, done));
      continue;
    }
    if (m.status === "recording") {
      log.warn(`recovering ${m.id}: recorder stopped unexpectedly, closing at last heartbeat`);
      m.endedAt = m.heartbeatAt;
      m.endReason = "the bot restarted during the meeting";
      m.endCode = "recorder_lost";
      m.recovered = true;
      m.status = "processing";
      // Utterances still open at the crash are lost; everything written to disk is kept.
      const end = Math.round(((m.endedAt - m.startedAt) * SAMPLE_RATE) / 1000);
      for (const p of Object.values(m.participants)) {
        p.utterances = p.utterances.filter((u) => u.start < end).map((u) => ({ ...u, end: Math.min(u.end, end) }));
        p.segments = p.segments.filter((s) => s * SEGMENT_SAMPLES < end);
      }
      saveLocal(m);
      emitWebhook(m, { type: "recording.ended" });
    }
    void processMeeting(client, m);
  }
}

