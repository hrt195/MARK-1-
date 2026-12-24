const {
  Client, Events, GatewayIntentBits, SlashCommandBuilder,
  PermissionFlagsBits, MessageFlags, EmbedBuilder,
} = require('discord.js');
const fs = require('fs');
const path = require('path');

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

// Warnings are saved to a file so they survive restarts.
const WARNS_FILE = path.join(__dirname, 'warns.json');
let warns = {};
try {
  warns = JSON.parse(fs.readFileSync(WARNS_FILE, 'utf8'));
} catch (err) {
  // Stop on a damaged file instead of overwriting it with an empty one.
  if (err.code !== 'ENOENT') throw err;
}

function saveWarns() {
  fs.writeFileSync(`${WARNS_FILE}.tmp`, JSON.stringify(warns, null, 2));
  fs.renameSync(`${WARNS_FILE}.tmp`, WARNS_FILE);
}

function command(name, description, permission, userDescription) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setDefaultMemberPermissions(permission)
    .addUserOption(o => o.setName('user').setDescription(userDescription).setRequired(true));
}
const reasonOption = o => o.setName('reason').setDescription('Reason').setMaxLength(400);

const commands = [
  command('ban', 'Ban a member from the server', PermissionFlagsBits.BanMembers, 'Member to ban')
    .addStringOption(reasonOption),
  command('kick', 'Kick a member from the server', PermissionFlagsBits.KickMembers, 'Member to kick')
    .addStringOption(reasonOption),
  command('timeout', 'Timeout a member', PermissionFlagsBits.ModerateMembers, 'Member to timeout')
    .addIntegerOption(o => o.setName('duration').setDescription('How long').setRequired(true)
      .addChoices(
        { name: '1 minute', value: 1 },
        { name: '5 minutes', value: 5 },
        { name: '10 minutes', value: 10 },
        { name: '1 hour', value: 60 },
        { name: '1 day', value: 1440 },
        { name: '1 week', value: 10080 },
      ))
    .addStringOption(reasonOption),
  command('warn', 'Warn a member', PermissionFlagsBits.ModerateMembers, 'Member to warn')
    .addStringOption(reasonOption),
  command('clearwarns', "Clear all of a member's warnings", PermissionFlagsBits.ModerateMembers, 'Member'),
  command('warnlist', "Show a member's warnings", PermissionFlagsBits.ModerateMembers, 'Member'),
];

async function register(guild) {
  try {
    await guild.commands.set(commands.map(c => c.toJSON()));
  } catch (err) {
    console.error(`Failed to register commands in ${guild.name}:`, err.message);
  }
}

client.once(Events.ClientReady, async () => {
  console.log(`Online: ${client.user.tag}`);
  for (const guild of client.guilds.cache.values()) await register(guild);
});
client.on(Events.GuildCreate, register);

async function sendWebhook(channel, payload) {
  const isThread = channel.isThread();
  const target = isThread ? channel.parent : channel;
  const hooks = await target.fetchWebhooks();
  const hook = hooks.find(h => h.owner?.id === client.user.id && h.token)
    ?? await target.createWebhook({ name: 'MARK-1' });
  await hook.send({
    ...payload,
    username: 'MARK-1',
    avatarURL: client.user.displayAvatarURL(),
    threadId: isThread ? channel.id : undefined,
  });
}

const PERMISSIONS = {
  ban: PermissionFlagsBits.BanMembers,
  kick: PermissionFlagsBits.KickMembers,
  timeout: PermissionFlagsBits.ModerateMembers,
  warn: PermissionFlagsBits.ModerateMembers,
  clearwarns: PermissionFlagsBits.ModerateMembers,
  warnlist: PermissionFlagsBits.ModerateMembers,
};

// Posts the public announcement, then confirms to the moderator.
async function announce(interaction, { color, title, user, fields = [], done }) {
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setThumbnail(user.displayAvatarURL())
    .addFields(
      { name: 'Member', value: `<@${user.id}> (${user.tag})` },
      { name: 'Moderator', value: `<@${interaction.user.id}>` },
      ...fields,
    )
    .setTimestamp();

  try {
    await sendWebhook(interaction.channel, { embeds: [embed], allowedMentions: { parse: [] } });
  } catch (err) {
    console.error('webhook:', err.message);
    return interaction.editReply(`${done} But I could not send the webhook. Give me the Manage Webhooks permission.`);
  }
  await interaction.editReply(done);
}

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand() || !Object.hasOwn(PERMISSIONS, interaction.commandName)) return;
  if (!interaction.inCachedGuild()) return;

  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { commandName: name, guild, member: moderator } = interaction;
    const user = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason') ?? 'No reason provided';
    const auditReason = `${interaction.user.tag}: ${reason}`;
    const key = `${guild.id}:${user.id}`;
    const list = warns[key] ?? [];

    if (!interaction.memberPermissions.has(PERMISSIONS[name]))
      return interaction.editReply("You don't have permission to use this command.");

    if (name === 'warnlist') {
      if (!list.length) return interaction.editReply('This member has no warnings.');
      const lines = list.slice(-10).map((w, i) =>
        `**${Math.max(list.length - 10, 0) + i + 1}.** <t:${w.time}:d> by <@${w.moderator}>: ${w.reason.slice(0, 300)}`);
      const embed = new EmbedBuilder()
        .setColor(0xfee75c)
        .setTitle(`Warnings for ${user.tag} (${list.length})`)
        .setDescription(lines.join('\n'));
      return interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    }

    if (user.id === moderator.id || user.id === client.user.id || user.id === guild.ownerId)
      return interaction.editReply('You cannot use this command on this member.');

    const target = await guild.members.fetch(user.id).catch(() => null);
    if (target && moderator.id !== guild.ownerId &&
        moderator.roles.highest.comparePositionTo(target.roles.highest) <= 0)
      return interaction.editReply("This member's role is higher than or equal to yours.");
    // Only ban and clearwarns make sense for someone who already left.
    if (!target && name !== 'ban' && name !== 'clearwarns')
      return interaction.editReply('This user is not in the server.');

    const reasonField = { name: 'Reason', value: reason };

    if (name === 'ban') {
      if (target && !target.bannable)
        return interaction.editReply("I can't ban this member. Move my role higher and give me the Ban Members permission.");
      await guild.members.ban(user.id, { reason: auditReason });
      return announce(interaction, { color: 0xed4245, title: '🔨 Member Banned', user, fields: [reasonField], done: 'Banned ✅' });
    }

    if (name === 'kick') {
      if (!target.kickable)
        return interaction.editReply("I can't kick this member. Move my role higher and give me the Kick Members permission.");
      await target.kick(auditReason);
      return announce(interaction, { color: 0xe67e22, title: '👢 Member Kicked', user, fields: [reasonField], done: 'Kicked ✅' });
    }

    if (name === 'timeout') {
      if (!target.moderatable)
        return interaction.editReply("I can't timeout this member. Administrators can't be timed out. Otherwise, move my role higher and give me the Timeout Members permission.");
      const minutes = interaction.options.getInteger('duration', true);
      await target.timeout(minutes * 60_000, auditReason);
      const until = Math.floor(Date.now() / 1000) + minutes * 60;
      return announce(interaction, {
        color: 0x9b59b6, title: '🔇 Member Timed Out', user,
        fields: [{ name: 'Ends', value: `<t:${until}:R>` }, reasonField], done: 'Timed out ✅',
      });
    }

    // Read the list again: another warn may have been saved while we were fetching the member.
    if (name === 'warn') {
      const updated = [...(warns[key] ?? []), { reason, moderator: moderator.id, time: Math.floor(Date.now() / 1000) }];
      warns[key] = updated;
      saveWarns();
      return announce(interaction, {
        color: 0xfee75c, title: '⚠️ Member Warned', user,
        fields: [reasonField, { name: 'Total warnings', value: String(updated.length) }], done: 'Warned ✅',
      });
    }

    const count = warns[key]?.length ?? 0;
    if (!count) return interaction.editReply('This member has no warnings.');
    delete warns[key];
    saveWarns();
    return announce(interaction, {
      color: 0x57f287, title: '🧹 Warnings Cleared', user,
      fields: [{ name: 'Removed', value: String(count) }], done: 'Warnings cleared ✅',
    });
  } catch (err) {
    console.error(err);
    if (interaction.deferred) await interaction.editReply('Something went wrong. The command failed.').catch(() => {});
  }
});

if (!process.env.DISCORD_TOKEN) {
  console.error('Set DISCORD_TOKEN in your hosting environment variables.');
  process.exit(1);
}
client.login(process.env.DISCORD_TOKEN);
