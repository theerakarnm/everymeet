import { Client, Events, GatewayIntentBits } from "discord.js";
import { startOutbox } from "./api/outbox.js";
import { config } from "./config.js";
import { activeSessions, startDiscordRecording, type StartDiscord } from "./recorder/session.js";
import { activeMeets, MeetSession, type StartMeet } from "./meet/session.js";
import { processMeeting, recoverUnfinished } from "./pipeline/run.js";
import { clearSlashCommands, handleInteraction, handleVoiceStateUpdate } from "./interactions.js";
import { startWebServer } from "./web/server.js";
import { logger } from "./util/log.js";

const log = logger("bot");
const c = config(); // fail fast on bad env

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

/** The API starts recordings through these; a platform that is not configured has none. */
const startMeet: StartMeet | undefined = c.MEET_RECORDER_URL
  ? (id, meet) => MeetSession.start(id, meet, (m) => void processMeeting(m))
  : undefined;
const startDiscord: StartDiscord | undefined = c.DISCORD_TOKEN
  ? (id, start) => startDiscordRecording(client, id, start, (m) => void processMeeting(m))
  : undefined;

client.on(Events.InteractionCreate, (interaction) => handleInteraction(interaction));
client.on(Events.VoiceStateUpdate, handleVoiceStateUpdate);

client.once(Events.ClientReady, async (ready) => {
  log.info(`logged in as ${ready.user.tag}`);
  await recoverUnfinished("discord");
  await clearSlashCommands(ready).catch((err) => log.warn("could not remove the slash commands of older builds", err));
});

async function shutdown(signal: string) {
  log.info(`${signal} received, stopping active recordings`);
  // Discord recordings end now; Google Meet recordings keep running on Cloudflare and are re-attached on boot.
  await Promise.allSettled([...activeSessions.values()].map((s) => s.shutdown()));
  for (const s of activeMeets.values()) await s.shutdown();
  // Processing continues after restart thanks to recoverUnfinished().
  await client.destroy();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (err) => log.error("unhandled rejection", err));

// Google Meet recordings run on Cloudflare and need no Discord login: re-attach them before anything can start a new one.
await recoverUnfinished("meet");
startOutbox();
startWebServer({ startMeet, startDiscord });
if (c.DISCORD_TOKEN) await client.login(c.DISCORD_TOKEN);
else log.info("Discord is off (DISCORD_TOKEN is not set)");
