import { MessageFlags, type Interaction, type VoiceState } from "discord.js";
import { activeSessions, CONTINUE_BUTTON_PREFIX } from "./recorder/session.js";
import { logger } from "./util/log.js";

const log = logger("bot");

/** The bot has no slash commands; a client that still shows the old ones gets told instead of an error. */
const COMMANDS_REMOVED = "Slash commands were removed: recordings now start through the everymeet HTTP API.";

export async function handleInteraction(interaction: Interaction): Promise<void> {
  try {
    if (interaction.isChatInputCommand()) {
      await interaction.reply({ content: COMMANDS_REMOVED, flags: MessageFlags.Ephemeral });
    } else if (interaction.isButton() && interaction.customId.startsWith(CONTINUE_BUTTON_PREFIX)) {
      const id = interaction.customId.slice(CONTINUE_BUTTON_PREFIX.length);
      const session = [...activeSessions.values()].find((s) => s.id === id);
      if (!session) {
        await interaction.update({ content: "This recording has already ended.", components: [] });
        return;
      }
      await session.handleContinue(interaction);
    }
  } catch (err) {
    log.error("interaction failed", err);
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      interaction.reply({ content: "Something went wrong.", flags: MessageFlags.Ephemeral }).catch((replyErr) => log.warn("could not answer an interaction", replyErr));
    }
  }
}

/** Removes the slash commands that older builds registered, globally and in each server, so Discord stops offering them. */
export async function clearSlashCommands(client: CommandOwners): Promise<void> {
  await clearOne("global", client.application.commands);
  for (const guild of client.guilds.cache.values()) await clearOne(`guild ${guild.id} (${guild.name})`, guild.commands);
}

/** What clearSlashCommands reads from the Discord client. */
export interface CommandOwners {
  application: { commands: { set(commands: []): Promise<unknown> } };
  guilds: { cache: { values(): Iterable<{ id: string; name: string; commands: { set(commands: []): Promise<unknown> } }> } };
}

/** One failure is logged, not thrown, so it cannot stop the other servers from being cleared. */
async function clearOne(where: string, commands: { set(commands: []): Promise<unknown> }): Promise<void> {
  try {
    await commands.set([]);
  } catch (err) {
    log.warn(`could not remove the slash commands of ${where}`, err);
  }
}

/** Any join/leave/move in the recorded channel re-checks the empty-channel rule. */
export function handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
  const session = activeSessions.get(newState.guild.id);
  if (!session) return;
  const id = session.manifest.voiceChannelId;
  if (oldState.channelId === id || newState.channelId === id) session.checkEmpty();
}
