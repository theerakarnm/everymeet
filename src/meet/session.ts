import { readFileSync, rmSync } from "node:fs";
import { emitWebhook } from "../api/events.js";
import { optionsOf } from "../api/options.js";
import { config, MEET_ADMIT_TIMEOUT_MS, MEET_MAX_DURATION_LIMIT_MIN, SAMPLE_RATE, SEGMENT_SAMPLES } from "../config.js";
import { meetingDir, saveEverywhere, saveLocal, type ApiOwner, type MeetInfo, type MeetManifest } from "../storage/manifest.js";
import { keys } from "../storage/keys.js";
import { deleteObject, putText } from "../storage/r2.js";
import { emptyProcessingUsage, type UsageCounters } from "../pipeline/usage.js";
import { logger } from "../util/log.js";
import { newSessionId } from "../util/pin.js";
import { sleep } from "../util/time.js";
import { MEET_PARTICIPANT_ID, type EndReason, type RecordingState, type RecordingStatus } from "./protocol.js";
import { recorder } from "./recorder-client.js";

const log = logger("meet");
/** As often as the container reports (meet/bot/runner.ts), so the API shows a state at most about 10 s old. */
const TICK_MS = 5_000;
/**
 * While the recorder is unreachable the bot keeps polling; it gives up only this long after the recorder's
 * own hard deadline (admit timeout + max duration + 10 min), when the recorder must have ended.
 */
export const GIVE_UP_GRACE_MS = 60 * 60_000;
/** The latest a Google Meet recording can end after its start request, whatever MEET_MAX_DURATION_MIN was then. */
export const LONGEST_MEET_MS = MEET_ADMIT_TIMEOUT_MS + MEET_MAX_DURATION_LIMIT_MIN * 60_000 + GIVE_UP_GRACE_MS + TICK_MS;
export const MEET_SPEAKER_NAME = "เสียงรวมจาก Google Meet";

type OnFinished = (manifest: MeetManifest) => void;

/** How the API starts a recording (src/index.ts binds the processing callback). */
export type StartMeet = (meet: MeetStart) => Promise<MeetSession>;

/** What a new recording starts with: every start now comes from an API client. */
export type MeetStart = MeetInfo & { api: ApiOwner };

/** Google Meet recordings in progress, by Meet code: one per call, at most MAX_CONCURRENT_RECORDINGS at once. */
export const activeMeets = new Map<string, MeetSession>();

/** Meet codes whose start is still writing its owner list entry; a second start for the code is refused as busy. */
const starting = new Set<string>();

/** Why a start was refused before anything reached the recorder. */
export type RefusalReason = "already_recording" | "busy";

const REFUSALS: Record<RefusalReason, () => string> = {
  already_recording: () => "this Google Meet call is already being recorded",
  busy: () => `at most ${config().MAX_CONCURRENT_RECORDINGS} Google Meet recordings run at once`,
};

/** The owner index of an API recording could not be written; nothing was sent to the recorder. */
export class StorageUnavailable extends Error {}

const OWNER_INDEX_TRIES = 3;
/** Wait after the first and the second failed owner list write. */
const OWNER_INDEX_BACKOFF_MS = [250, 1_000];

/** A start that the limits refuse; nothing was sent to the recorder. */
export class MeetRefused extends Error {
  constructor(readonly reason: RefusalReason) {
    super(REFUSALS[reason]());
  }
}

/**
 * A Google Meet recording. The meet-recorder Worker's container (meet/) does the recording; this side owns
 * the manifest, polls the recorder, reports problems by webhook, and hands the result to processing.
 */
export class MeetSession {
  private tick?: NodeJS.Timeout;
  private polling = false;
  private readonly giveUpAt: number;
  private stopReason?: string;
  private finishing?: Promise<void>;
  /** What the recorder reported last; the API shows it. */
  state: RecordingState = "starting";

  private constructor(
    readonly manifest: MeetManifest,
    private readonly onFinished: OnFinished,
  ) {
    this.giveUpAt = manifest.startedAt + MEET_ADMIT_TIMEOUT_MS + this.maxDurationMin * 60_000 + GIVE_UP_GRACE_MS;
  }

  /** Sends the bot into `meet`. Throws MeetRefused when a limit is reached. */
  static async start(meet: MeetStart, onFinished: OnFinished): Promise<MeetSession> {
    const c = config();
    const now = Date.now();
    // Checked and reserved in one synchronous block, so two starts at the same moment cannot both pass.
    if (starting.has(meet.code)) throw new MeetRefused("busy");
    checkLimits(meet.code);
    starting.add(meet.code);
    const manifest: MeetManifest = {
      id: newSessionId(),
      meet,
      requestedAt: now,
      startedAt: now,
      heartbeatAt: now,
      status: "recording",
      participants: {},
    };
    const s = new MeetSession(manifest, onFinished);
    let indexKey: string | undefined;
    try {
      // Listed before the recorder starts: a recording that the owner list misses would never show up in /usage.
      indexKey = await writeOwnerIndex(meet.api.client, meet.api.ownerId, manifest);
      // Checked again and registered in one synchronous block: other recordings may have started during the write.
      checkLimits(meet.code);
      activeMeets.set(meet.code, s);
    } catch (err) {
      if (indexKey) await forgetOwnerIndex(indexKey);
      throw err;
    } finally {
      starting.delete(meet.code);
    }
    const { consentMessage } = optionsOf(meet.api);
    try {
      // Saved before the recorder starts, so recoverUnfinished() re-attaches if this process dies right after.
      saveLocal(manifest);
      await recorder.start(manifest.id, {
        meetUrl: meet.url,
        authState: c.MEET_AUTH_STATE_FILE ? readAuthState(c.MEET_AUTH_STATE_FILE) : undefined,
        sampleRate: SAMPLE_RATE,
        segmentSamples: SEGMENT_SAMPLES,
        admitTimeoutMs: MEET_ADMIT_TIMEOUT_MS,
        aloneTimeoutMs: c.EMPTY_CHANNEL_TIMEOUT_MIN * 60_000,
        maxDurationMs: s.maxDurationMin * 60_000,
        ...(consentMessage === undefined ? {} : { consentMessage }),
      });
    } catch (err) {
      // The request may have reached the Worker even though it failed here (a timeout): make sure no bot joins.
      recorder.stop(manifest.id).catch(() => {});
      activeMeets.delete(meet.code);
      rmSync(meetingDir(manifest.id), { recursive: true, force: true });
      if (indexKey) await forgetOwnerIndex(indexKey);
      throw err;
    }
    await s.save();
    s.tick = setInterval(() => void s.poll(), TICK_MS);
    log.info(`recording Google Meet ${meet.code} as ${manifest.id} for API client ${meet.api.client}`);
    return s;
  }

  /** Re-attach to a recording that kept running on Cloudflare while this process restarted. */
  static resume(manifest: MeetManifest, onFinished: OnFinished): MeetSession {
    const s = new MeetSession(manifest, onFinished);
    activeMeets.set(manifest.meet.code, s);
    s.tick = setInterval(() => void s.poll(), TICK_MS);
    void s.poll();
    log.info(`re-attached to Google Meet recording ${manifest.id}`);
    return s;
  }

  get id(): string {
    return this.manifest.id;
  }

  private get maxDurationMin(): number {
    return optionsOf(this.manifest.meet.api).maxDurationMin;
  }

  private get code(): string {
    return this.manifest.meet.code;
  }

  /** True once someone asked the recorder to stop. */
  get stopping(): boolean {
    return this.stopReason !== undefined;
  }

  /**
   * Asks the recorder to leave the call; processing starts when it reports the end.
   * Throws when the recorder cannot be reached (it still stops by itself when the call empties or hits the limit).
   */
  async end(reason: string): Promise<void> {
    if (this.finishing) return;
    // Set before the await: the poll can see the end while the stop request is still on its way.
    const before = this.stopReason;
    this.stopReason ??= reason;
    try {
      await recorder.stop(this.id);
    } catch (err) {
      this.stopReason = before;
      throw err;
    }
  }

  /** The recording goes on in the cloud; boot re-attaches to it. */
  async shutdown(): Promise<void> {
    clearInterval(this.tick);
  }

  private async poll(): Promise<void> {
    if (this.polling || this.finishing) return;
    this.polling = true;
    try {
      let status: RecordingStatus | undefined;
      try {
        status = await recorder.status(this.id);
      } catch (err) {
        log.warn(`could not reach the Google Meet recorder for ${this.id}`, err);
        // An outage is like a restart: the recording goes on in the cloud, so keep following it.
        if (Date.now() >= this.giveUpAt) await this.finish(undefined);
        return;
      }
      if (status) this.state = status.state;
      // Also when the first poll that sees the capture already sees the end: a short call still reports its start.
      if (status?.captureStartedAt !== undefined && !this.manifest.participants[MEET_PARTICIPANT_ID]) {
        await this.recordingStarted(status, status.captureStartedAt);
      }
      if (!status || status.state === "ended") {
        await this.finish(status);
        return;
      }
      this.manifest.heartbeatAt = Date.now();
      try {
        saveLocal(this.manifest);
      } catch (err) {
        log.error("could not save manifest", err);
      }
    } finally {
      this.polling = false;
    }
  }

  private async recordingStarted(status: RecordingStatus, captureStartedAt: number): Promise<void> {
    this.manifest.startedAt = captureStartedAt;
    this.manifest.participants[MEET_PARTICIPANT_ID] = {
      displayName: MEET_SPEAKER_NAME,
      utterances: [],
      segments: [],
      uploaded: [],
    };
    await this.save();
    emitWebhook(this.manifest, { type: "recording.started" });
    // The Meet chat notice is the only consent notice; if it failed, the API caller must tell people.
    if (!status.consentPosted) {
      emitWebhook(this.manifest, { type: "recording.notice_failed" });
    }
  }

  private finish(status: RecordingStatus | undefined): Promise<void> {
    this.finishing ??= this.doFinish(status);
    return this.finishing;
  }

  private async doFinish(status: RecordingStatus | undefined): Promise<void> {
    clearInterval(this.tick);
    activeMeets.delete(this.code);
    const m = this.manifest;
    const end = status?.end;
    const segments = status?.segments ?? [];
    m.endReason = this.stopReason ?? describeMeetEnd(end?.reason, this.maxDurationMin);
    m.endCode = this.stopReason ? "stopped" : (end?.reason ?? "recorder_lost");
    const usage: UsageCounters = (m.usage ??= emptyProcessingUsage());
    if (m.requestedAt !== undefined) usage.recorderSeconds = Math.round((Date.now() - m.requestedAt) / 1000);
    if (status?.participants !== undefined) usage.participants = status.participants;

    if (!status || status.captureStartedAt === undefined || segments.length === 0) {
      m.status = "failed";
      m.endedAt = Date.now();
      m.error = `nothing was recorded (${end ? `${end.reason}${end.detail ? `: ${end.detail}` : ""}` : "the recorder lost this recording"})`;
      await this.save();
      emitWebhook(m, { type: "recording.failed" });
      log.warn(`Google Meet recording ${m.id} ended without audio: ${m.error}`);
      return;
    }

    const lastSample = Math.max(...segments.map((s) => s.index * SEGMENT_SAMPLES + s.samples));
    m.startedAt = status.captureStartedAt;
    m.endedAt = m.startedAt + Math.round((lastSample * 1000) / SAMPLE_RATE);
    m.heartbeatAt = m.endedAt;
    usage.recordedSeconds = lastSample / SAMPLE_RATE;
    if (end?.reason === "container_lost" || end?.reason === "crashed") m.recovered = true;
    const p = (m.participants[MEET_PARTICIPANT_ID] ??= {
      displayName: MEET_SPEAKER_NAME,
      utterances: [],
      segments: [],
      uploaded: [],
    });
    p.segments = segments.map((s) => s.index).sort((a, b) => a - b);
    p.uploaded = [...p.segments]; // the Worker lists only segments it stored in R2
    m.status = "processing";
    await this.save();
    log.info(`Google Meet recording ${m.id} ended: ${m.endReason}`);
    emitWebhook(m, { type: "recording.ended" });
    this.onFinished(m);
  }

  private async save(): Promise<void> {
    try {
      await saveEverywhere(this.manifest);
    } catch (err) {
      log.error(`could not upload manifest ${this.id}, keeping the local copy`, err);
      saveLocal(this.manifest);
    }
  }
}

/** Why a Google Meet recording ended, in Thai, for people (endReason); endCode is the same for machines. */
function describeMeetEnd(reason: EndReason | undefined, maxDurationMin: number): string {
  switch (reason) {
    case "stopped":
      return "มีคนกดหยุดบันทึก";
    case "alone":
      return "ไม่มีผู้เข้าร่วมคนอื่นอยู่ในห้องแล้ว";
    case "removed":
      return "บอทถูกนำออกจากห้อง Google Meet";
    case "meeting_ended":
      return "การประชุม Google Meet จบแล้ว";
    case "max_duration":
      return `บันทึกครบเวลาสูงสุด ${maxDurationMin} นาที`;
    case "not_admitted":
      return "ไม่มีใครรับบอทเข้าห้อง";
    case "denied":
      return "บอทไม่ได้รับอนุญาตให้เข้าห้อง";
    case "auth_expired":
      return "บัญชี Google ของบอทหมดอายุการเข้าสู่ระบบ";
    case "join_failed":
      return "หน้า Google Meet ไม่มีปุ่มเข้าร่วม";
    default:
      return "เครื่องบันทึก Google Meet หยุดทำงานโดยไม่คาดคิด";
  }
}

/** Throws MeetRefused when `code` is being recorded or every recorder slot is taken; starts still writing their owner list entry hold no slot. */
function checkLimits(code: string): void {
  if (activeMeets.has(code)) throw new MeetRefused("already_recording");
  if (activeMeets.size >= config().MAX_CONCURRENT_RECORDINGS) throw new MeetRefused("busy");
}

/** Retried with a short backoff because a start that cannot be listed is refused; returns the key written. */
async function writeOwnerIndex(client: string, ownerId: string, m: MeetManifest): Promise<string> {
  const key = keys.ownerIndex(client, ownerId, m.startedAt, m.id);
  for (let attempt = 1; ; attempt++) {
    try {
      await putText(key, "", "text/plain");
      return key;
    } catch (err) {
      if (attempt === OWNER_INDEX_TRIES) throw new StorageUnavailable("the owner list could not be written", { cause: err });
      log.warn(`owner list write for ${m.id} failed (attempt ${attempt}), retrying`, err);
      await sleep(OWNER_INDEX_BACKOFF_MS[attempt - 1]!);
    }
  }
}

/** Best effort: the start's own error must reach the caller, and the list and /usage skip a leftover entry anyway. */
async function forgetOwnerIndex(key: string): Promise<void> {
  try {
    await deleteObject(key);
  } catch (err) {
    log.warn(`could not delete the owner list entry ${key} of a start that failed`, err);
  }
}

/**
 * Reads the bot account session and checks it is JSON before a container is paid for.
 * The error never quotes the file: JSON.parse messages can contain a piece of the session.
 */
function readAuthState(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
    JSON.parse(text);
  } catch {
    throw new Error("the bot account session file (MEET_AUTH_STATE_FILE) is missing or not valid JSON");
  }
  return text;
}
