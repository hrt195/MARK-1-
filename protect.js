// Anti-nuke: punishes channel renames and mass deletes, and anyone using /nuke.
const {
  SlashCommandBuilder, PermissionFlagsBits, MessageFlags, AuditLogEvent, Events,
} = require('discord.js');
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'trusted.json');
let trusted = {};
try {
  trusted = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
}

const commands = [
  new SlashCommandBuilder().setName('trust').setDescription('Add or remove a member/bot the protection ignores')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption(o => o.setName('user').setDescription('Member or bot').setRequired(true)),
];

// How many actions within 10 seconds count as an attack.
const LIMITS = new Map([
  [AuditLogEvent.ChannelDelete, 2],
  [AuditLogEvent.RoleDelete, 2],
  [AuditLogEvent.ChannelCreate, 4],
]);
const recent = new Map();

const isSafe = (guild, id) =>
  id === guild.ownerId || id === guild.client.user.id || trusted[guild.id]?.includes(id);

async function tellOwner(guild, text) {
  await guild.fetchOwner().then(o => o.send(`🛡️ ${guild.name}: ${text}`)).catch(() => {});
}

async function kick(guild, id, why) {
  try {
    await guild.members.kick(id, why);
    await tellOwner(guild, `kicked <@${id}> (${why})`);
  } catch (err) {
    console.error('kick:', err.message);
    await tellOwner(guild, `could NOT kick <@${id}> (${why}). Move my role to the top.`);
  }
}

async function ban(guild, id, why) {
  try {
    await guild.bans.create(id, { reason: why });
    await tellOwner(guild, `banned <@${id}> (${why})`);
  } catch (err) {
    console.error('ban:', err.message);
    await tellOwner(guild, `could NOT ban <@${id}> (${why}). Move my role to the top.`);
  }
}

function setup(client) {
  client.on(Events.GuildAuditLogEntryCreate, async (entry, guild) => {
    const { action, executorId, targetId, changes } = entry;
    if (!executorId || isSafe(guild, executorId)) return;

    if (action === AuditLogEvent.ChannelUpdate) {
      const name = changes.find(c => c.key === 'name');
      if (!name) return;
      // Kick first, then put the old name back.
      await kick(guild, executorId, 'renamed a channel');
      await guild.channels.cache.get(targetId)?.setName(name.old, 'Anti-nuke')
        .catch(err => console.error('rename back:', err.message));
      return;
    }

    if (!LIMITS.has(action)) return;
    const key = `${guild.id}:${executorId}:${action}`;
    const now = Date.now();
    const times = [...(recent.get(key) ?? []).filter(t => now - t < 10_000), now];
    recent.set(key, times);
    if (times.length === LIMITS.get(action)) await kick(guild, executorId, 'mass channel/role changes');
  });

  client.on(Events.MessageCreate, async message => {
    if (!message.inGuild() || message.webhookId && !message.interactionMetadata) return;
    const { guild } = message;

    // Another bot's /nuke slash command: ban the person and the bot.
    const used = message.interaction?.commandName?.split(' ')[0].toLowerCase();
    if (used === 'nuke') {
      const user = message.interaction.user.id;
      if (isSafe(guild, user)) return;
      await ban(guild, user, 'used /nuke');
      const bot = message.applicationId ?? message.author.id;
      if (!isSafe(guild, bot)) await ban(guild, bot, 'bot with a /nuke command');
      return;
    }

    // "/nuke" typed as a normal message.
    if (/^\s*\/nuke\b/i.test(message.content) && !isSafe(guild, message.author.id)) {
      await message.delete().catch(() => {});
      await ban(guild, message.author.id, 'typed /nuke');
    }
  });

  client.on(Events.InteractionCreate, async interaction => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'trust' || !interaction.inCachedGuild()) return;
    const reply = content => interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(console.error);
    if (interaction.user.id !== interaction.guild.ownerId) return reply('Only the server owner can use this.');

    const { id } = interaction.options.getUser('user', true);
    const list = trusted[interaction.guild.id] ?? [];
    const removing = list.includes(id);
    trusted[interaction.guild.id] = removing ? list.filter(x => x !== id) : [...list, id];
    fs.writeFileSync(FILE, JSON.stringify(trusted));
    await reply(removing ? `<@${id}> is no longer trusted.` : `<@${id}> is now trusted ✅`);
  });
}

module.exports = { commands, setup };
