import { config } from "./src/config.js";

// Lists the slash commands Discord still holds for this bot; the engine clears them at boot, so all lists should be empty.
const c = config();
const api = "https://discord.com/api/v10";
const headers = { Authorization: `Bot ${c.DISCORD_TOKEN}` };

const me = await (await fetch(`${api}/oauth2/applications/@me`, { headers })).json();
console.log("application id:", me.id, "| name:", me.name);
const acmds = await (await fetch(`${api}/applications/${me.id}/commands`, { headers })).json();
console.log("global commands:", Array.isArray(acmds) ? acmds.map((x: any) => x.name) : acmds);
const guilds = await (await fetch(`${api}/users/@me/guilds`, { headers })).json();
for (const g of guilds) {
  const gcmds = await (await fetch(`${api}/applications/${me.id}/guilds/${g.id}/commands`, { headers })).json();
  console.log(`  ${g.id}  ${g.name}:`, Array.isArray(gcmds) ? gcmds.map((x: any) => x.name) : gcmds);
}
