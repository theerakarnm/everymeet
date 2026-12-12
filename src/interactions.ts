import { MessageFlags, type Client, type Interaction, type VoiceState } from "discord.js";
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
export async function clearSlashCommands(client: Client<true>): Promise<void> {
  await client.application.commands.set([]);
  for (const guild of client.guilds.cache.values()) await guild.commands.set([]);
}

/** Any join/leave/move in the recorded channel re-checks the empty-channel rule. */
export function handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
  const session = activeSessions.get(newState.guild.id);
  if (!session) return;
  const id = session.manifest.voiceChannelId;
  if (oldState.channelId === id || newState.channelId === id) session.checkEmpty();
}
