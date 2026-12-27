require('dotenv').config();
const {
  Client, Events, GatewayIntentBits, SlashCommandBuilder,
  PermissionFlagsBits, MessageFlags, EmbedBuilder,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType,
  IntentsBitField, REST, Routes, Partials,
} = require('discord.js');
const fs = require('fs');
const path = require('path');

// None of these need to be switched on in the Developer Portal (the extra ones are added in start()).
const INTENTS = [
  GatewayIntentBits.Guilds, GatewayIntentBits.GuildModeration, GatewayIntentBits.GuildMessages,
  GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildInvites,
];
// Partials let deleted messages and leaving members be logged even if sent before a restart.
const client = new Client({ intents: INTENTS, partials: [Partials.Message, Partials.Channel, Partials.GuildMember] });

// Warnings and welcome settings are saved to files so they survive restarts.
function loadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    // Stop on a damaged file instead of overwriting it with an empty one.
    if (err.code !== 'ENOENT') throw err;
    return {};
  }
}

function saveJson(file, data) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

const WARNS_FILE = path.join(__dirname, 'warns.json');
const WELCOME_FILE = path.join(__dirname, 'welcome.json');
const warns = loadJson(WARNS_FILE);
const welcomes = loadJson(WELCOME_FILE);

// The lines of the welcome message; each one is a channel picked in /welcome-setup.
const WELCOME_LINES = [
  ['announcement', 'Check This'],
  ['chat', 'Chat Here'],
  ['ticket', 'Ticket'],
  ['tag', 'Put the tag'],
  ['rules', "Don't forget to read the rules here"],
];

const welcomeSetup = new SlashCommandBuilder()
  .setName('welcome-setup')
  .setDescription('Set up the welcome message')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addStringOption(o => o.setName('text').setDescription('Title, e.g. Welcome To Valtryx').setRequired(true).setMaxLength(60))
  .addStringOption(o => o.setName('image').setDescription('Direct image or GIF link').setRequired(true));
for (const [name] of WELCOME_LINES)
  welcomeSetup.addChannelOption(o => o.setName(name).setDescription(`The ${name} channel`));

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
  new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('Send a ticket panel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(o => o.setName('text').setDescription('Panel text (use \\n for a new line)').setRequired(true).setMaxLength(2000))
    .addStringOption(o => o.setName('gif').setDescription('Direct GIF or image link').setRequired(true))
    .addChannelOption(o => o.setName('channel').setDescription('Channel for the panel').setRequired(true)
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
    .addRoleOption(o => o.setName('staff').setDescription('Role that can see and answer tickets')),
  welcomeSetup,
  new SlashCommandBuilder()
    .setName('change-welcome')
    .setDescription('Change the welcome title')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(o => o.setName('text').setDescription('New title').setRequired(true).setMaxLength(60)),
  new SlashCommandBuilder()
    .setName('welcome')
    .setDescription('Choose the welcome channel and send a preview')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption(o => o.setName('channel').setDescription('Channel to send it to').setRequired(true)
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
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

// Without a name, messages go out as MARK-1; with a guild, as the server itself.
async function sendWebhook(channel, payload, guild) {
  const isThread = channel.isThread();
  const target = isThread ? channel.parent : channel;
  const hooks = await target.fetchWebhooks();
  const hook = hooks.find(h => h.owner?.id === client.user.id && h.token)
    ?? await target.createWebhook({ name: 'MARK-1' });
  // Discord rejects webhook names containing "discord" or "clyde".
  const serverName = guild?.name.replace(/discord|clyde/gi, '***').slice(0, 80);
  await hook.send({
    ...payload,
    username: serverName ?? 'MARK-1',
    avatarURL: guild ? guild.iconURL({ extension: 'png', size: 256 }) ?? undefined : client.user.displayAvatarURL(),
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

const button = (id, label, emoji, style) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(id).setLabel(label).setEmoji(emoji).setStyle(style));

commands.push(...require('./blacklist')({ client, loadJson, saveJson, sendWebhook, button }).commands);
commands.push(...require('./logs')({ client, loadJson, saveJson, sendWebhook }).commands);
commands.push(...require('./leaves')({ client, loadJson, saveJson, sendWebhook }).commands);
commands.push(...require('./hunter')({ client, loadJson, saveJson }).commands);
commands.push(...require('./guard')({ client, loadJson, saveJson }).commands);
commands.push(...require('./extra')({ client, loadJson, saveJson }).commands);
commands.push(...require('./copy')({ client }).commands);

function isImageLink(link) {
  try {
    const url = new URL(link);
    return ['http:', 'https:'].includes(url.protocol) && /\.(gif|png|jpe?g|webp)$/i.test(url.pathname);
  } catch {
    return false;
  }
}

async function sendPanel(interaction) {
  if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild))
    return interaction.editReply("You don't have permission to use this command.");

  const text = interaction.options.getString('text', true).replaceAll('\\n', '\n');
  const gif = interaction.options.getString('gif', true).trim();
  const channel = interaction.options.getChannel('channel', true);
  const staff = interaction.options.getRole('staff');
  if (!isImageLink(gif))
    return interaction.editReply('That is not a direct image link. It has to end with .gif, .png, .jpg or .webp (before any "?").');

  const embed = new EmbedBuilder().setColor(0x5865f2).setDescription(text).setImage(gif);
  try {
    await sendWebhook(channel, {
      embeds: [embed],
      components: [button(`ticket_open:${staff?.id ?? ''}`, 'Open Ticket', '🎫', ButtonStyle.Primary)],
      allowedMentions: { parse: [] },
    }, interaction.guild);
  } catch (err) {
    console.error('ticket panel:', err.message);
    return interaction.editReply('I could not send the panel. Give me View Channel and Manage Webhooks in that channel.');
  }
  await interaction.editReply(`Ticket panel sent to <#${channel.id}> ✅`);
}

function welcomeMessage(guild, userId, saved) {
  // Spaces center the title inside the box.
  const title = saved.text.replaceAll('`', "'");
  const padding = ' '.repeat(Math.max(0, Math.floor((32 - title.length) / 2)));
  const lines = [
    `• You <@${userId}>`,
    ...WELCOME_LINES.filter(([name]) => saved.channels?.[name])
      .map(([name, label]) => `• ${label} <#${saved.channels[name]}>`),
  ];
  const embed = new EmbedBuilder()
    .setColor(0x14305c)
    .setDescription(`>>> \`\`\`\n${padding}${title}\n\`\`\`\n**${lines.join('\n')}**`)
    .setImage(saved.image);
  return { content: `<@${userId}>`, embeds: [embed], allowedMentions: { users: [userId] } };
}

async function setupWelcome(interaction) {
  if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild))
    return interaction.editReply("You don't have permission to use this command.");

  const text = interaction.options.getString('text', true);
  const image = interaction.options.getString('image', true).trim();
  if (!isImageLink(image))
    return interaction.editReply('That is not a direct image link. It has to end with .gif, .png, .jpg or .webp (before any "?").');

  const old = welcomes[interaction.guild.id];
  const channels = { ...old?.channels };
  for (const [name] of WELCOME_LINES) {
    const channel = interaction.options.getChannel(name);
    if (channel) channels[name] = channel.id;
  }
  welcomes[interaction.guild.id] = { ...old, text, image, channels };
  saveJson(WELCOME_FILE, welcomes);
  await interaction.editReply('Welcome message saved ✅ Now use /welcome to choose the channel.');
}

async function changeWelcome(interaction) {
  if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild))
    return interaction.editReply("You don't have permission to use this command.");

  const saved = welcomes[interaction.guild.id];
  if (!saved) return interaction.editReply('Set the message first with /welcome-setup.');
  saved.text = interaction.options.getString('text', true);
  saveJson(WELCOME_FILE, welcomes);
  await interaction.editReply('Welcome title changed ✅');
}

async function sendWelcome(interaction) {
  if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild))
    return interaction.editReply("You don't have permission to use this command.");

  const saved = welcomes[interaction.guild.id];
  if (!saved) return interaction.editReply('Set the message first with /welcome-setup.');

  const channel = interaction.options.getChannel('channel', true);
  try {
    await sendWebhook(channel, welcomeMessage(interaction.guild, interaction.user.id, saved), interaction.guild);
  } catch (err) {
    console.error('welcome:', err.message);
    return interaction.editReply('I could not send it. Give me View Channel and Manage Webhooks in that channel.');
  }
  saved.channelId = channel.id;
  saveJson(WELCOME_FILE, welcomes);
  const automatic = client.options.intents?.has(GatewayIntentBits.GuildMembers)
    ? 'New members will be welcomed there automatically.'
    : 'To welcome new members automatically, turn on Server Members Intent in the Developer Portal and restart me.';
  await interaction.editReply(`Preview sent to <#${channel.id}> ✅ ${automatic}`);
}

client.on(Events.GuildMemberAdd, async member => {
  const saved = welcomes[member.guild.id];
  if (!saved?.channelId) return;
  try {
    const channel = await member.guild.channels.fetch(saved.channelId);
    await sendWebhook(channel, welcomeMessage(member.guild, member.id, saved), member.guild);
  } catch (err) {
    console.error('welcome:', err.message);
  }
});

const opening = new Set(); // stops a double click from creating two tickets

async function openTicket(interaction, staffId, kind = 'ticket') {
  const { guild, user } = interaction;
  const topic = `${kind}:${user.id}`;
  const key = `${guild.id}:${topic}`;
  if (opening.has(key)) return interaction.editReply('Your ticket is being created.');
  opening.add(key);
  try {
    const existing = guild.channels.cache.find(c => c.topic === topic);
    if (existing) return interaction.editReply(`You already have a ticket: <#${existing.id}>`);

    const allow = [
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles,
    ];
    const staff = staffId ? guild.roles.cache.get(staffId) : null;
    let channel;
    try {
      channel = await guild.channels.create({
        name: `${kind}-${user.username}`,
        type: ChannelType.GuildText,
        parent: interaction.channel.parentId,
        topic,
        permissionOverwrites: [
          { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
          { id: user.id, allow },
          { id: client.user.id, allow },
          ...(staff ? [{ id: staff.id, allow }] : []),
        ],
      });
    } catch (err) {
      console.error('ticket channel:', err.message);
      return interaction.editReply("I couldn't create the ticket. An admin needs to give me the Manage Channels permission.");
    }

    const message = {
      content: `<@${user.id}>${staff ? ` <@&${staff.id}>` : ''} Welcome! Tell us how we can help.`,
      components: [button(`ticket_close:${staff?.id ?? ''}`, 'Close Ticket', '🔒', ButtonStyle.Danger)],
      allowedMentions: { users: [user.id], roles: staff ? [staff.id] : [] },
    };
    try {
      await sendWebhook(channel, message, guild);
    } catch (err) {
      console.error('ticket message:', err.message);
      await channel.send(message);
    }
    await interaction.editReply(`Your ticket is ready: <#${channel.id}>`);
  } finally {
    opening.delete(key);
  }
}

async function closeTicket(interaction, staffId) {
  const { channel, user, member } = interaction;
  if (!/^(ticket|appeal):/.test(channel.topic ?? '')) return interaction.editReply('This is not a ticket channel.');
  const allowed = channel.topic.endsWith(`:${user.id}`)
    || interaction.memberPermissions.has(PermissionFlagsBits.ManageChannels)
    || (staffId && member.roles.cache.has(staffId));
  if (!allowed) return interaction.editReply("You can't close this ticket.");

  await interaction.editReply('Closing the ticket...');
  await channel.delete(`Ticket closed by ${user.tag}`);
}

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isButton() || !interaction.inCachedGuild()) return;
  const [action, staffId] = interaction.customId.split(':');
  const openAppeal = (i, staff) => openTicket(i, staff, 'appeal');
  const run = { ticket_open: openTicket, appeal_open: openAppeal, ticket_close: closeTicket }[action];
  if (!run) return;

  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await run(interaction, staffId);
  } catch (err) {
    console.error(err);
    if (interaction.deferred) await interaction.editReply('Something went wrong.').catch(() => {});
  }
});

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand() || !['ticket', 'welcome-setup', 'change-welcome', 'welcome'].includes(interaction.commandName) &&
      !Object.hasOwn(PERMISSIONS, interaction.commandName)) return;
  if (!interaction.inCachedGuild()) return;

  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { commandName: name, guild, member: moderator } = interaction;
    if (name === 'ticket') return await sendPanel(interaction);
    if (name === 'welcome-setup') return await setupWelcome(interaction);
    if (name === 'change-welcome') return await changeWelcome(interaction);
    if (name === 'welcome') return await sendWelcome(interaction);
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
      saveJson(WARNS_FILE, warns);
      return announce(interaction, {
        color: 0xfee75c, title: '⚠️ Member Warned', user,
        fields: [reasonField, { name: 'Total warnings', value: String(updated.length) }], done: 'Warned ✅',
      });
    }

    const count = warns[key]?.length ?? 0;
    if (!count) return interaction.editReply('This member has no warnings.');
    delete warns[key];
    saveJson(WARNS_FILE, warns);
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
// Asking for the members intent while it is off in the Developer Portal would
// stop the whole bot from logging in, so check first.
async function start() {
  try {
    const app = await new REST().setToken(process.env.DISCORD_TOKEN).get(Routes.currentApplication());
    const intents = [...INTENTS];
    if (app.flags & ((1 << 14) | (1 << 15))) intents.push(GatewayIntentBits.GuildMembers);
    else console.warn('Server Members Intent is off: joins and leaves will not be welcomed or logged.');
    if (app.flags & ((1 << 18) | (1 << 19))) intents.push(GatewayIntentBits.MessageContent);
    else console.warn('Message Content Intent is off: logs will not show message text.');
    client.options.intents = new IntentsBitField(intents);
  } catch (err) {
    console.error('intent check:', err.message);
  }
  await client.login(process.env.DISCORD_TOKEN);
}

start();
