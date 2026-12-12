import { join } from "node:path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type Client,
  type Guild,
  type Message,
  type MessageCreateOptions,
  type VoiceBasedChannel,
} from "discord.js";
import {
  EndBehaviorType,
  VoiceConnectionStatus,
  entersState,
  joinVoiceChannel,
  type VoiceConnection,
} from "@discordjs/voice";
import OpusScript from "opusscript";
import { emitWebhook } from "../api/events.js";
import { optionsOf } from "../api/options.js";
import { forgetOwnerIndex, writeOwnerIndex } from "../api/owner-index.js";
import { config, SAMPLE_RATE, SEGMENT_SAMPLES } from "../config.js";
import type { RecordingState } from "../meet/protocol.js";
import { emptyProcessingUsage, type UsageCounters } from "../pipeline/usage.js";
import { meetingDir, saveEverywhere, saveLocal, type ApiOwner, type DiscordManifest, type EndCode, type Manifest } from "../storage/manifest.js";
import { newSessionId } from "../util/pin.js";
import { logger } from "../util/log.js";
import { TrackWriter, segmentPath } from "./track-writer.js";
import { SegmentUploader } from "./segment-uploader.js";

const log = logger("session");

export const CONTINUE_BUTTON_PREFIX = "meeting-continue:";
/** Wait this long past a segment boundary before closing it, so late packets still land. */
const SEGMENT_GRACE_SAMPLES = SAMPLE_RATE * 15;
const TICK_MS = 15_000;

/** One active recording per guild (a bot can only be in one voice channel per guild). */
export const activeSessions = new Map<string, MeetingSession>();

type OnFinished = (manifest: Manifest) => void;

/** The recording notice in the voice channel's chat (consent / PDPA); every recording posts it when the bot joins. */
const DISCORD_NOTICE =
  "🔴 บอทนี้กำลังบันทึกเสียงในห้องนี้เพื่อจัดทำบันทึกการประชุม (This voice channel is being recorded to write meeting minutes.)";
const DISCORD_STOPPED = "⏹️ หยุดบันทึกเสียงแล้ว (Recording stopped.)";

/** Nothing the bot posts may ping @everyone, a role or a user, whatever a start's consentMessage holds. */
const NO_PINGS = { parse: [] } satisfies MessageCreateOptions["allowedMentions"];

/** The join notice: the fixed line, the AGPL source offer, then the start's own message as an extra line. */
function discordNotice(sourceCodeUrl: string, consentMessage?: string): string {
  return [DISCORD_NOTICE, `Source code (AGPL-3.0): ${sourceCodeUrl}`, ...(consentMessage ? [consentMessage] : [])].join("\n");
}

/** Why an API start in Discord was refused; nothing joined. */
export type DiscordRefusal = "already_recording" | "guild_not_found" | "channel_not_found" | "not_voice_channel" | "missing_permissions";

export class DiscordRefused extends Error {
  constructor(readonly reason: DiscordRefusal) {
    super(`Discord start refused: ${reason}`);
  }
}

/** The Discord client is not logged in (yet); a later start can work. */
export class DiscordUnavailable extends Error {}

/** What an API start of a Discord recording asks for; the ids were checked as snowflakes at the boundary. */
export interface DiscordStart {
  guildId: string;
  channelId: string;
  title?: string;
  api: ApiOwner;
}

/** How the API starts a Discord recording under an id it chose (src/index.ts binds the client and processing). */
export type StartDiscord = (id: string, start: DiscordStart) => Promise<MeetingSession>;

/** Finds the guild and voice channel in the client's cache and joins it; throws DiscordRefused when it cannot. */
export async function startDiscordRecording(client: Client, id: string, start: DiscordStart, onFinished: OnFinished): Promise<MeetingSession> {
  if (!client.isReady()) throw new DiscordUnavailable("the Discord client is not connected yet");
  const guild = client.guilds.cache.get(start.guildId);
  if (!guild) throw new DiscordRefused("guild_not_found");
  const channel = guild.channels.cache.get(start.channelId);
  if (!channel) throw new DiscordRefused("channel_not_found");
  if (!channel.isVoiceBased()) throw new DiscordRefused("not_voice_channel");
  const me = guild.members.me;
  if (!me || !channel.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
    throw new DiscordRefused("missing_permissions");
  }
  return MeetingSession.start({ id, guild, channel, title: start.title, api: start.api, onFinished });
}

/** How a recording came to be: an API start, or /record in a text channel. */
type Origin = { api: ApiOwner; title?: string } | { commandChannelId: string; startedBy: { id: string; name: string } };

export class MeetingSession {
  readonly manifest: DiscordManifest;
  private connection!: VoiceConnection;
  private readonly channel: VoiceBasedChannel;
  private readonly writers = new Map<string, TrackWriter>();
  private readonly uploader: SegmentUploader;
  private readonly startedAtMs: number;
  private tick?: NodeJS.Timeout;
  private promptTimer?: NodeJS.Timeout;
  private promptTimeout?: NodeJS.Timeout;
  private promptMessage?: Message;
  private emptyTimer?: NodeJS.Timeout;
  private maxTimer?: NodeJS.Timeout;
  private ending?: Promise<void>;

  private constructor(
    id: string,
    private readonly guild: Guild,
    channel: VoiceBasedChannel,
    origin: Origin,
    private readonly onFinished: OnFinished,
  ) {
    this.startedAtMs = Date.now();
    this.channel = channel;
    this.manifest = {
      id,
      guildId: guild.id,
      guildName: guild.name,
      voiceChannelId: channel.id,
      voiceChannelName: channel.name,
      ...origin,
      requestedAt: this.startedAtMs,
      startedAt: this.startedAtMs,
      heartbeatAt: this.startedAtMs,
      status: "recording",
      participants: {},
    };
    this.uploader = new SegmentUploader(this.manifest);
  }

  /** Joins `channel` and records it. Throws DiscordRefused("already_recording") when the guild already records. */
  static async start(opts: { id?: string; guild: Guild; channel: VoiceBasedChannel; onFinished: OnFinished } & Origin): Promise<MeetingSession> {
    const { id = newSessionId(), guild, channel, onFinished, ...origin } = opts;
    // Checked and reserved in one synchronous block, so two starts for one guild cannot both pass.
    if (activeSessions.has(guild.id)) throw new DiscordRefused("already_recording");
    const s = new MeetingSession(id, guild, channel, origin, onFinished);
    activeSessions.set(guild.id, s);
    let indexKey: string | undefined;
    try {
      // Listed before the bot joins: a recording that the owner list misses would never show up in /usage.
      if (s.manifest.api) indexKey = await writeOwnerIndex(s.manifest.api.client, s.manifest.api.ownerId, s.manifest);
      await s.join(channel);
      await saveEverywhere(s.manifest);
    } catch (err) {
      activeSessions.delete(guild.id);
      s.connection?.destroy();
      if (indexKey) await forgetOwnerIndex(indexKey);
      throw err;
    }
    emitWebhook(s.manifest, { type: "recording.started" });
    await s.announce();
    s.tick = setInterval(() => s.onTick(), TICK_MS);
    s.schedulePrompt();
    const { maxDurationMin } = optionsOf(s.manifest.api);
    s.maxTimer = setTimeout(() => void s.end("max_duration", `reached the limit of ${maxDurationMin} minutes`), maxDurationMin * 60_000);
    s.checkEmpty();
    log.info(`recording ${s.manifest.id} in #${channel.name} (${guild.name})`);
    return s;
  }

  get id(): string {
    return this.manifest.id;
  }

  /** "ended" once it stops; the API then shows it as processing. */
  get state(): RecordingState {
    return this.ending ? "ended" : "recording";
  }

  get stopping(): boolean {
    return this.ending !== undefined;
  }

  /** Stops over the API: answers at once, processing follows. */
  async requestStop(reason: string): Promise<void> {
    void this.end("stopped", reason);
  }

  /** Posts the join notice in the voice channel's chat; if that fails, the API caller must tell people. */
  private async announce(): Promise<void> {
    const content = discordNotice(config().SOURCE_CODE_URL, optionsOf(this.manifest.api).consentMessage);
    try {
      await this.channel.send({ content, allowedMentions: NO_PINGS });
    } catch (err) {
      log.warn(`could not post the recording notice for ${this.id}`, err);
      emitWebhook(this.manifest, { type: "recording.notice_failed" });
    }
  }

  /** Current position on the meeting timeline, in samples. */
  private nowSample(): number {
    return Math.floor(((Date.now() - this.startedAtMs) * SAMPLE_RATE) / 1000);
  }

  private async join(channel: VoiceBasedChannel): Promise<void> {
    this.connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false, // must be undeafened to receive audio
      selfMute: true,
    });
    await entersState(this.connection, VoiceConnectionStatus.Ready, 20_000);

    this.connection.receiver.speaking.on("start", (userId) => this.subscribe(userId));

    this.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        // Discord moves or reconnects the bot sometimes; give it a moment.
        await Promise.race([
          entersState(this.connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(this.connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        void this.end("removed", "the bot was disconnected from the voice channel");
      }
    });
    this.connection.on("error", (err) => log.error(`voice connection error ${this.id}`, err));
  }

  private writerFor(userId: string): TrackWriter {
    let w = this.writers.get(userId);
    if (!w) {
      const dir = join(meetingDir(this.id), "segments", userId);
      w = new TrackWriter(dir, (index) => {
        const p = this.manifest.participants[userId];
        if (p && !p.segments.includes(index)) p.segments.push(index);
      });
      this.writers.set(userId, w);
    }
    return w;
  }

  private ensureParticipant(userId: string): void {
    if (this.manifest.participants[userId]) return;
    const member = this.guild.members.cache.get(userId);
    this.manifest.participants[userId] = {
      displayName: member?.displayName ?? userId,
      utterances: [],
      segments: [],
      uploaded: [],
    };
    if (!member) {
      this.guild.members
        .fetch(userId)
        .then((m) => {
          this.manifest.participants[userId]!.displayName = m.displayName;
        })
        .catch(() => {});
    }
  }

  private subscribe(userId: string): void {
    if (this.ending) return;
    const receiver = this.connection.receiver;
    if (receiver.subscriptions.has(userId)) return;
    const member = this.guild.members.cache.get(userId);
    if (member?.user.bot) return;

    this.ensureParticipant(userId);
    const writer = this.writerFor(userId);
    const stream = receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 1_000 },
    });
    // A fresh decoder per utterance: Discord sends 48 kHz Opus, libopus decodes straight to 24 kHz mono.
    const decoder = new OpusScript(SAMPLE_RATE as 24000, 1, OpusScript.Application.VOIP);
    let started = false;
    let finished = false;

    stream.on("data", (packet: Buffer) => {
      if (finished) return;
      if (!started) {
        writer.beginUtterance(this.nowSample());
        started = true;
      }
      try {
        writer.write(decoder.decode(packet));
      } catch {
        // Corrupt or undecryptable packet: skip it.
      }
    });

    const finish = () => {
      if (finished) return;
      finished = true;
      const u = writer.endUtterance();
      if (u) this.manifest.participants[userId]!.utterances.push(u);
      try {
        decoder.delete();
      } catch {}
    };
    stream.once("end", finish);
    stream.once("close", finish);
    stream.on("error", (err) => {
      log.warn(`receive stream error for ${userId}`, err);
      finish();
    });
  }

  /** Heartbeat + close and upload segments that are complete. */
  private onTick(): void {
    this.manifest.heartbeatAt = Date.now();
    const safeBoundary = Math.floor((this.nowSample() - SEGMENT_GRACE_SAMPLES) / SEGMENT_SAMPLES);
    for (const [userId, writer] of this.writers) {
      for (const index of writer.openSegments()) {
        const segEnd = (index + 1) * SEGMENT_SAMPLES;
        if (index < safeBoundary && (!writer.speaking || writer.cursor >= segEnd)) {
          const path = writer.closeSegment(index);
          this.uploader.enqueue(userId, index, path);
        }
      }
    }
    try {
      saveLocal(this.manifest);
    } catch (err) {
      log.error("could not save manifest", err);
    }
  }

  // ---- auto-end rules -------------------------------------------------------

  private schedulePrompt(): void {
    const c = config();
    clearTimeout(this.promptTimer);
    this.promptTimer = setTimeout(() => void this.showPrompt(), c.CONTINUE_PROMPT_AFTER_MIN * 60_000);
  }

  private async showPrompt(): Promise<void> {
    if (this.ending) return;
    const c = config();
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${CONTINUE_BUTTON_PREFIX}${this.id}`)
        .setLabel("Continue recording")
        .setStyle(ButtonStyle.Primary),
    );
    const content =
      `This meeting in **${this.manifest.voiceChannelName}** has been recording for ` +
      `${c.CONTINUE_PROMPT_AFTER_MIN} minutes. Continue recording? ` +
      `If nobody clicks within ${c.CONTINUE_PROMPT_TIMEOUT_MIN} minutes, I will end the recording.`;
    // A prompt that cannot be posted counts as not answered: the recording never runs on because nobody saw it.
    try {
      this.promptMessage = await this.channel.send({ content, components: [row], allowedMentions: NO_PINGS });
    } catch (err) {
      log.warn(`could not post the continue prompt for ${this.id}; it ends unless someone answers in time`, err);
    }
    this.promptTimeout = setTimeout(
      () => void this.end("not_continued", `nobody clicked "Continue recording" within ${c.CONTINUE_PROMPT_TIMEOUT_MIN} minutes`),
      c.CONTINUE_PROMPT_TIMEOUT_MIN * 60_000,
    );
  }

  async handleContinue(interaction: ButtonInteraction): Promise<void> {
    if (this.ending || !this.promptTimeout) {
      await interaction.reply({ content: "This recording has already ended.", flags: MessageFlags.Ephemeral });
      return;
    }
    clearTimeout(this.promptTimeout);
    this.promptTimeout = undefined;
    const name = interaction.member && "displayName" in interaction.member ? interaction.member.displayName : interaction.user.username;
    await interaction.update({
      content: `Recording continues in **${this.manifest.voiceChannelName}** (confirmed by ${name}).`,
      components: [],
    });
    this.promptMessage = undefined;
    this.schedulePrompt();
  }

  /** Called on every voice state change in this guild. */
  checkEmpty(): void {
    if (this.ending) return;
    const channel = this.guild.channels.cache.get(this.manifest.voiceChannelId);
    const humans = channel?.isVoiceBased() ? channel.members.filter((m) => !m.user.bot).size : 0;
    if (humans > 0) {
      clearTimeout(this.emptyTimer);
      this.emptyTimer = undefined;
    } else if (!this.emptyTimer) {
      const min = config().EMPTY_CHANNEL_TIMEOUT_MIN;
      this.emptyTimer = setTimeout(
        () => void this.end("alone", `everyone left the channel for ${min} minutes`),
        min * 60_000,
      );
    }
  }

  // ---- stop -----------------------------------------------------------------

  /** Stop recording and hand the meeting to the processing pipeline. Safe to call more than once. */
  end(code: EndCode, reason: string): Promise<void> {
    this.ending ??= this.doEnd(code, reason);
    return this.ending;
  }

  /** A Discord recording cannot outlive the process, so it ends now; recoverUnfinished() covers a hard kill. */
  shutdown(): Promise<void> {
    return this.end("shutdown", "the bot is shutting down");
  }

  private async doEnd(code: EndCode, reason: string): Promise<void> {
    log.info(`ending ${this.id}: ${reason}`);
    clearInterval(this.tick);
    clearTimeout(this.promptTimer);
    clearTimeout(this.promptTimeout);
    clearTimeout(this.emptyTimer);
    clearTimeout(this.maxTimer);
    this.channel.send({ content: DISCORD_STOPPED, allowedMentions: NO_PINGS }).catch((err) => log.warn(`could not post the stop notice for ${this.id}`, err));
    if (this.promptMessage) {
      this.promptMessage.edit({ content: `Recording ended: ${reason}.`, components: [] }).catch(() => {});
    }

    // Stop receiving and flush utterances still in progress.
    for (const stream of this.connection.receiver.subscriptions.values()) stream.destroy();
    for (const [userId, writer] of this.writers) {
      const u = writer.endUtterance();
      if (u) this.manifest.participants[userId]?.utterances.push(u);
    }
    try {
      this.connection.destroy();
    } catch {}
    activeSessions.delete(this.guild.id);

    const endSample = Math.max(this.nowSample(), ...[...this.writers.values()].map((w) => w.cursor));
    const m = this.manifest;
    m.endedAt = this.startedAtMs + Math.round((endSample * 1000) / SAMPLE_RATE);
    m.endReason = reason;
    m.endCode = code;
    const usage: UsageCounters = (m.usage ??= emptyProcessingUsage());
    usage.recordedSeconds = endSample / SAMPLE_RATE;
    usage.recorderSeconds = Math.round((Date.now() - (m.requestedAt ?? m.startedAt)) / 1000);

    // Close every open segment; the last one is cut to the meeting length.
    for (const [userId, writer] of this.writers) {
      for (const index of writer.openSegments()) {
        const len = Math.min(SEGMENT_SAMPLES, endSample - index * SEGMENT_SAMPLES);
        this.uploader.enqueue(userId, index, writer.closeSegment(index, len));
      }
      writer.closeAll();
    }
    await this.uploader.drain();

    m.status = "processing";
    try {
      await saveEverywhere(m);
    } catch (err) {
      log.error("could not upload manifest, continuing with local copy", err);
      saveLocal(m);
    }
    emitWebhook(m, { type: "recording.ended" });
    this.onFinished(m);
  }
}

export { segmentPath };
