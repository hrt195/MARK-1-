const {
  Events, AuditLogEvent, SlashCommandBuilder, PermissionFlagsBits: P, PermissionsBitField,
  EmbedBuilder, ChannelType,
} = require('discord.js');
const path = require('path');

const FILE = path.join(__dirname, 'logs.json');
const GREEN = 0x57f287, RED = 0xed4245, YELLOW = 0xfee75c, BLUE = 0x5865f2;
const INVITE_LINK = /(discord\.gg|discord(app)?\.com\/invite)\/[\w-]+/i;

const cut = (text, max = 1024) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const user = id => (id ? `<@${id}> (\`${id}\`)` : 'Unknown');
// 'MemberRoleUpdate' -> 'Member Role Update'
const words = name => name.replace(/([a-z])([A-Z])/g, '$1 $2');

module.exports = function logs({ client, loadJson, saveJson, sendWebhook }) {
  const data = loadJson(FILE); // { guildId: channelId }

  const commands = [
    new SlashCommandBuilder()
      .setName('logs')
      .setDescription('Choose the channel for server logs')
      .setDefaultMemberPermissions(P.Administrator)
      .addChannelOption(o => o.setName('channel').setDescription('Log channel').setRequired(true)
        .addChannelTypes(ChannelType.GuildText)),
  ];

  async function send(guild, { color, title, fields, about }) {
    const channelId = data[guild?.id];
    if (!channelId) return;
    try {
      const channel = await guild.channels.fetch(channelId);
      const embed = new EmbedBuilder()
        .setColor(color)
        .setTitle(title)
        .addFields(fields.filter(([, value]) => value).slice(0, 25)
          .map(([name, value]) => ({ name, value: cut(String(value)) })))
        .setTimestamp();
      if (about) embed.setThumbnail(about.displayAvatarURL({ size: 256 }));
      await sendWebhook(channel, { embeds: [embed], allowedMentions: { parse: [] } });
    } catch (err) {
      console.error('logs:', err.message);
    }
  }

  function describeChange({ key, old, new: now }) {
    if (key === '$add') return `➕ Roles given: ${now.map(r => `<@&${r.id}>`).join(' ')}`;
    if (key === '$remove') return `➖ Roles removed: ${now.map(r => `<@&${r.id}>`).join(' ')}`;
    if (['permissions', 'allow', 'deny'].includes(key)) {
      const before = new PermissionsBitField(BigInt(old ?? 0)).toArray();
      const after = new PermissionsBitField(BigInt(now ?? 0)).toArray();
      const added = after.filter(p => !before.includes(p)).map(p => `+${p}`);
      const removed = before.filter(p => !after.includes(p)).map(p => `-${p}`);
      return `**${key}**: ${[...added, ...removed].join(', ') || 'no change'}`;
    }
    const show = v => (v === undefined || v === null || v === '' ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v));
    return `**${key}**: ${cut(show(old), 200)} → ${cut(show(now), 200)}`;
  }

  // The audit log covers roles, channels, permissions, bans, kicks, invites, webhooks, bots and more.
  client.on(Events.GuildAuditLogEntryCreate, async (entry, guild) => {
    if (!data[guild.id]) return;
    const name = AuditLogEvent[entry.action] ?? `Action ${entry.action}`;
    const about = entry.targetType === 'User' && entry.targetId
      ? await client.users.fetch(entry.targetId).catch(() => null) : null;

    let target = entry.targetId ? `\`${entry.targetId}\`` : '';
    const oldName = entry.changes.find(c => c.key === 'name');
    if (entry.targetType === 'User') target = user(entry.targetId);
    else if (entry.targetType === 'Role' && entry.targetId) target = `<@&${entry.targetId}> ${oldName?.new ?? oldName?.old ?? ''}`;
    else if (entry.targetType === 'Channel' && entry.targetId) target = `<#${entry.targetId}> ${oldName?.new ?? oldName?.old ?? ''}`;

    const extra = entry.extra ?? {};
    await send(guild, {
      color: /Delete|Remove|Ban|Kick|Prune/.test(name) && !/BanRemove/.test(name) ? RED : /Create|Add/.test(name) ? GREEN : YELLOW,
      title: `📋 ${words(name)}`,
      about,
      fields: [
        ['By', user(entry.executorId)],
        ['Target', target],
        ['Channel', extra.channel?.id && `<#${extra.channel.id}>`],
        // Channel permission edits say which role or member was changed.
        ['Permissions for', name.startsWith('ChannelOverwrite') && extra.id && (extra.user ? `<@${extra.id}>` : `<@&${extra.id}>`)],
        ['Count', extra.count && String(extra.count)],
        ['Changes', entry.changes.map(describeChange).join('\n')],
        ['Reason', entry.reason],
      ],
    });
  });

  client.on(Events.GuildMemberAdd, member => send(member.guild, {
    color: GREEN, title: '📥 Member Joined', about: member.user,
    fields: [
      ['Member', `${user(member.id)} ${member.user.tag}`],
      ['Account created', `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`],
      ['Members', String(member.guild.memberCount)],
    ],
  }));

  client.on(Events.GuildMemberRemove, member => send(member.guild, {
    color: RED, title: '📤 Member Left', about: member.user,
    fields: [
      ['Member', `${user(member.id)} ${member.user.tag}`],
      ['Roles', member.roles.cache.filter(r => r.id !== member.guild.id).map(r => `<@&${r.id}>`).join(' ')],
      ['Members', String(member.guild.memberCount)],
    ],
  }));

  const messageFields = message => [
    ['Member', message.author ? `${user(message.author.id)} ${message.author.tag}` : 'Unknown (sent before the bot started)'],
    ['Channel', `<#${message.channelId}>`],
  ];

  client.on(Events.MessageCreate, async message => {
    if (!message.guild || message.author.bot || message.webhookId) return;
    const found = [];
    if (message.mentions.everyone) found.push('@everyone / @here');
    found.push(...message.mentions.roles.map(r => `<@&${r.id}>`));
    found.push(...message.mentions.users.map(u => `<@${u.id}>`));
    const invite = INVITE_LINK.test(message.content);
    if (!found.length && !invite) return;
    await send(message.guild, {
      color: BLUE, title: invite ? '🔗 Invite Link Sent' : '📣 Mention', about: message.author,
      fields: [...messageFields(message), ['Mentioned', found.join(' ')], ['Message', message.content], ['Link', message.url]],
    });
  });

  client.on(Events.MessageUpdate, async (old, message) => {
    if (!message.guild || message.author?.bot || message.webhookId) return;
    // Discord also sends updates for link previews and pins; only log text edits.
    if (!message.editedTimestamp || old.content === message.content) return;
    await send(message.guild, {
      color: YELLOW, title: '✏️ Message Edited', about: message.author,
      fields: [...messageFields(message), ['Before', old.content], ['After', message.content], ['Link', message.url]],
    });
  });

  client.on(Events.MessageDelete, async message => {
    if (!message.guild || message.channelId === data[message.guild.id] && message.webhookId) return;
    await send(message.guild, {
      color: RED, title: '🗑️ Message Deleted', about: message.author,
      fields: [
        ...messageFields(message),
        ['Message', message.content],
        ['Files', message.attachments?.map(a => a.url).join('\n')],
      ],
    });
  });

  client.on(Events.VoiceStateUpdate, async (old, now) => {
    if (old.channelId === now.channelId) return;
    const member = now.member ?? old.member;
    await send(now.guild, {
      color: BLUE,
      title: !old.channelId ? '🔊 Joined Voice' : !now.channelId ? '🔇 Left Voice' : '🔀 Moved Voice',
      about: member?.user,
      fields: [
        ['Member', user(now.id)],
        ['From', old.channelId && `<#${old.channelId}>`],
        ['To', now.channelId && `<#${now.channelId}>`],
      ],
    });
  });

  client.on(Events.InteractionCreate, async interaction => {
    if (!interaction.isChatInputCommand() || !interaction.inCachedGuild() || interaction.commandName !== 'logs') return;
    try {
      await interaction.deferReply({ flags: 64 });
      if (!interaction.memberPermissions.has(P.Administrator))
        return await interaction.editReply("You don't have permission to use this command.");
      const channel = interaction.options.getChannel('channel', true);
      const me = await interaction.guild.members.fetchMe();
      if (!me.permissions.has([P.ViewAuditLog, P.ManageWebhooks]))
        return await interaction.editReply('Give me View Audit Log and Manage Webhooks (or Administrator).');
      await sendWebhook(channel, {
        embeds: [new EmbedBuilder().setColor(GREEN).setDescription(`✅ Logs will be sent here. Set by <@${interaction.user.id}>`)],
        allowedMentions: { parse: [] },
      });
      data[interaction.guild.id] = channel.id;
      saveJson(FILE, data);
      await interaction.editReply(`Logs channel: <#${channel.id}> ✅`);
    } catch (err) {
      console.error('logs setup:', err);
      await interaction.editReply('I could not use that channel. Give me Administrator.').catch(() => {});
    }
  });

  return { commands };
};
