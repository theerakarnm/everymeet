import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import type { EndReason } from "../meet/protocol.js";
import type { RecordingOptions } from "../api/options.js";
import type { UsageCounters } from "../pipeline/usage.js";
import { keys } from "./keys.js";
import { getText, putText } from "./r2.js";

export type MeetingStatus = "recording" | "processing" | "done" | "failed";

/**
 * Why a recording ended: the Meet recorder's reasons, "recorder_lost" when the engine lost the recorder (or, on
 * Discord, restarted mid-meeting), and for Discord "not_continued" (nobody answered the continue prompt) and "shutdown".
 */
export type EndCode = EndReason | "recorder_lost" | "not_continued" | "shutdown";

/** A stretch of one speaker's audio, in samples on the shared meeting timeline. */
export interface Utterance {
  start: number;
  end: number;
}

export interface Participant {
  displayName: string;
  utterances: Utterance[];
  /** Segment indexes that hold audio for this user. */
  segments: number[];
  /** Segment indexes already uploaded to R2 as FLAC. */
  uploaded: number[];
}

/** What every recording has, whatever started it. */
interface ManifestBase {
  id: string;
  /** Epoch ms the start was asked for; startedAt later becomes the capture start. Absent on older recordings. */
  requestedAt?: number;
  startedAt: number;
  endedAt?: number;
  endReason?: string;
  /** Why it ended, for machines (the API); endReason is the text for people. */
  endCode?: EndCode;
  /** Last time the recorder was alive; used as the end time after a crash. */
  heartbeatAt: number;
  status: MeetingStatus;
  recovered?: boolean;
  participants: Record<string, Participant>;
  outputs?: {
    mixed?: string;
    tracks?: Record<string, string>;
    transcript?: string;
    summaryFull?: string;
    summaryShort?: string;
    postedMessageUrl?: string;
  };
  error?: string;
  /** Absent on manifests written before usage was metered. */
  usage?: UsageCounters;
}

/** A Discord voice channel recording; its minutes are posted in Discord. */
export interface DiscordManifest extends ManifestBase {
  meet?: undefined;
  /** Absent on recordings started with /record; the API never shows those. */
  api?: ApiOwner;
  /** The start request's title. */
  title?: string;
  guildId: string;
  guildName: string;
  voiceChannelId: string;
  voiceChannelName: string;
  /** Text channel where /record was used (fallback output); absent on API starts. */
  commandChannelId?: string;
  /** Who used /record; absent on API starts. */
  startedBy?: { id: string; name: string };
}

/** The API client and owner of a recording started over /api/v1. */
export interface ApiOwner {
  /** API client name from API_KEYS: the tenant boundary. */
  client: string;
  ownerId: string;
  metadata: Record<string, string>;
  /** Where this recording's webhooks go; recordings of older builds may have none. */
  webhookUrl?: string;
  /** Absent on recordings of older builds; read through optionsOf(). */
  options?: RecordingOptions;
}

/**
 * Which Google Meet call is recorded and for whom. Manifests of older builds also hold startedBy, recipients,
 * api.delivery and a PIN hash; nothing reads them, and no answer or webhook may copy them.
 */
export interface MeetInfo {
  url: string;
  code: string;
  /** The start request's title, or "Google Meet <code>". */
  title: string;
  /** New recordings start only over the API; older builds also started them from the /meet page and calendar invitations. */
  trigger: "calendar" | "web" | "api";
  /** Absent on recordings of older builds that started from the /meet page or a calendar invitation. */
  api?: ApiOwner;
}

/** A Google Meet recording (one mixed track); it reports by webhook. */
export interface MeetManifest extends ManifestBase {
  meet: MeetInfo;
}

export type Manifest = DiscordManifest | MeetManifest;

/** Who started a recording over the API; undefined for recordings started otherwise, which the API never shows. */
export const apiOwnerOf = (m: Manifest): ApiOwner | undefined => (m.meet ? m.meet.api : m.api);

export const meetingDir = (id: string) => join(config().DATA_DIR, "meetings", id);

export function saveLocal(m: Manifest): void {
  const dir = meetingDir(m.id);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, "manifest.json.tmp");
  writeFileSync(tmp, JSON.stringify(m, null, 2));
  renameSync(tmp, join(dir, "manifest.json")); // atomic replace
}

export async function saveRemote(m: Manifest): Promise<void> {
  await putText(keys.manifest(m.id), JSON.stringify(m), "application/json");
}

export async function saveEverywhere(m: Manifest): Promise<void> {
  saveLocal(m);
  await saveRemote(m);
}

export function loadLocal(id: string): Manifest | undefined {
  const p = join(meetingDir(id), "manifest.json");
  if (!existsSync(p)) return undefined;
  return JSON.parse(readFileSync(p, "utf8")) as Manifest;
}

export async function loadRemote(id: string): Promise<Manifest | undefined> {
  const raw = await getText(keys.manifest(id));
  return raw ? (JSON.parse(raw) as Manifest) : undefined;
}

/** Meetings left unfinished on this disk (bot crashed or restarted mid-way). */
export function unfinishedLocal(): Manifest[] {
  const root = join(config().DATA_DIR, "meetings");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((id) => {
      try {
        return loadLocal(id);
      } catch {
        return undefined;
      }
    })
    .filter((m): m is Manifest => !!m && (m.status === "recording" || m.status === "processing"));
}
