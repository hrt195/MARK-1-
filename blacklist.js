const {
  Events, SlashCommandBuilder, PermissionFlagsBits: P, EmbedBuilder, ButtonStyle,
  ChannelType, OverwriteType,
} = require('discord.js');
const path = require('path');

const FILE = path.join(__dirname, 'blacklist.json');
const APPEAL_TEXT = 'Submit your appeal to be removed from the blacklist.';

module.exports = function blacklist({ client, loadJson, saveJson, sendWebhook, button }) {
  // { guildId: { channelId, roleId, staffId, users: { userId: { reason, roles, hidden } } } }
  const data = loadJson(FILE);
  const save = () => saveJson(FILE, data);
  const busy = new Set();

  const userCommand = (name, description) => new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setDefaultMemberPermissions(P.BanMembers)
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true));

  const commands = [
    new SlashCommandBuilder()
      .setName('blacklist-setup')
      .setDescription('Choose the appeal channel and the blacklist role')
      .setDefaultMemberPermissions(P.Administrator)
      .addChannelOption(o => o.setName('channel').setDescription('Only blacklisted members will see it')
        .setRequired(true).addChannelTypes(ChannelType.GuildText))
      .addRoleOption(o => o.setName('role').setDescription('Blacklist role').setRequired(true))
      .addRoleOption(o => o.setName('staff').setDescription('Role that can see and answer appeals')),
    userCommand('blacklist', 'Blacklist a member')
      .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(400)),
    userCommand('unblacklist', 'Remove a member from the blacklist'),
    new SlashCommandBuilder()
      .setName('blacklist-list')
      .setDescription('Show all blacklisted members')
      .setDefaultMemberPermissions(P.BanMembers),
  ];

  // Threads follow their parent channel, so they are skipped.
  const hideFromRole = (channel, config) => {
    if (channel.isThread() || channel.id === config.channelId) return null;
    return channel.permissionOverwrites.edit(config.roleId, { ViewChannel: false }, { type: OverwriteType.Role });
  };

  async function setup(interaction) {
    const { guild } = interaction;
    const channel = interaction.options.getChannel('channel', true);
    const role = interaction.options.getRole('role', true);
    const staff = interaction.options.getRole('staff');
    const old = data[guild.id];
    const me = await guild.members.fetchMe();

    if (!me.permissions.has([P.ManageRoles, P.ManageChannels, P.ManageWebhooks]))
      return interaction.editReply('Give me Manage Roles, Manage Channels and Manage Webhooks (or Administrator).');
    if (role.id === guild.id || role.managed || me.roles.highest.comparePositionTo(role) <= 0)
      return interaction.editReply('Pick a normal role that is below my role.');
    if (staff && (staff.id === role.id || staff.id === guild.id))
      return interaction.editReply('The staff role cannot be the blacklist role or @everyone.');
    if (old && old.roleId !== role.id && Object.keys(old.users).length)
      return interaction.editReply('Remove everyone from the blacklist before changing the role.');

    const see = [P.ViewChannel, P.ReadMessageHistory];
    // set() replaces the old permissions, so no other role keeps access to this channel.
    await channel.permissionOverwrites.set([
      { id: client.user.id, type: OverwriteType.Member, allow: [...see, P.SendMessages, P.ManageWebhooks, P.ManageChannels] },
      { id: guild.id, type: OverwriteType.Role, deny: [P.ViewChannel] },
      { id: role.id, type: OverwriteType.Role, allow: see, deny: [P.SendMessages] },
    ]);

    const config = { channelId: channel.id, roleId: role.id, staffId: staff?.id ?? null, users: old?.users ?? {} };
    data[guild.id] = config;
    save();

    let failed = 0;
    for (const other of (await guild.channels.fetch()).values()) {
      if (!other) continue;
      try {
        await hideFromRole(other, config);
      } catch (err) {
        failed++;
        console.error(`blacklist hide #${other.name}:`, err.message);
      }
    }

    await sendWebhook(channel, {
      embeds: [new EmbedBuilder().setColor(0x2b2d31).setDescription(APPEAL_TEXT)],
      components: [button(`appeal_open:${config.staffId ?? ''}`, 'Open Ticket', '🎫', ButtonStyle.Primary)],
      allowedMentions: { parse: [] },
    }, guild);

    await interaction.editReply(failed
      ? `Saved, but I could not hide ${failed} channel(s) from the role. Give me Administrator and run this again.`
      : 'Blacklist is ready ✅');
  }

  // A role that is still on the member (e.g. Server Booster) or a personal permission
  // can beat the blacklist role, so those channels are hidden from the member directly.
  async function hideLeftovers(member, config, record) {
    let failed = 0;
    for (const channel of (await member.guild.channels.fetch()).values()) {
      if (!channel || channel.isThread() || channel.id === config.channelId) continue;
      if (channel.topic === `appeal:${member.id}`) continue;
      if (!channel.permissionsFor(member)?.has(P.ViewChannel)) continue;
      const own = channel.permissionOverwrites.cache.get(member.id);
      const before = own?.allow.has(P.ViewChannel) ? true : null;
      try {
        await channel.permissionOverwrites.edit(member.id, { ViewChannel: false }, { type: OverwriteType.Member });
        record.hidden[channel.id] ??= before;
        save();
      } catch (err) {
        failed++;
        console.error(`blacklist hide #${channel.name}:`, err.message);
      }
    }
    return failed;
  }

  async function announce(interaction, color, title, user, fields, done) {
    const embed = new EmbedBuilder()
      .setColor(color)
      .setTitle(title)
      .setThumbnail(user.displayAvatarURL({ size: 256 }))
      .addFields({ name: 'Member', value: `<@${user.id}> (${user.tag})` }, ...fields)
      .setTimestamp();
    try {
      await sendWebhook(interaction.channel, { embeds: [embed], allowedMentions: { parse: [] } });
    } catch (err) {
      console.error('webhook:', err.message);
      return interaction.editReply(`${done} But I could not send the webhook. Give me Manage Webhooks.`);
    }
    await interaction.editReply(done);
  }

  async function add(interaction, config) {
    const { guild, member: moderator } = interaction;
    const user = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason', true);

    if (user.id === moderator.id || user.id === client.user.id || user.id === guild.ownerId)
      return interaction.editReply('You cannot use this command on this member.');
    if (config.users[user.id]) return interaction.editReply('This member is already blacklisted.');

    const member = await guild.members.fetch({ user: user.id, force: true }).catch(() => null);
    if (!member) return interaction.editReply('This user is not in the server.');
    if (moderator.id !== guild.ownerId && moderator.roles.highest.comparePositionTo(member.roles.highest) <= 0)
      return interaction.editReply("This member's role is higher than or equal to yours.");
    const role = await guild.roles.fetch(config.roleId);
    if (!role) return interaction.editReply('The blacklist role was deleted. Run /blacklist-setup again.');
    if (!member.manageable) return interaction.editReply("I can't change this member's roles. Move my role higher.");

    // Managed roles (bot, booster) cannot be removed by anyone.
    const kept = member.roles.cache.filter(r => r.managed);
    const removed = member.roles.cache.filter(r => !r.managed && r.id !== guild.id && r.id !== role.id);
    if (removed.some(r => !r.editable))
      return interaction.editReply('This member has a role above mine. Move my role to the top.');

    // Saved first, so the old roles are not lost if the bot restarts halfway.
    const record = { reason, roles: [...removed.keys()], hidden: {} };
    config.users[user.id] = record;
    save();
    let updated;
    try {
      updated = await member.roles.set([...kept.keys(), role.id], `Blacklisted by ${interaction.user.tag}`);
    } catch (err) {
      delete config.users[user.id];
      save();
      throw err;
    }

    const failed = await hideLeftovers(updated, config, record);
    await updated.voice.disconnect().catch(() => {}); // fails when they are not in voice
    await announce(interaction, 0x000000, '⛔ Member Blacklisted', user, [{ name: 'Reason', value: reason }],
      failed ? `Blacklisted ✅ (${failed} channel(s) could not be hidden)` : 'Blacklisted ✅');
  }

  async function remove(interaction, config) {
    const { guild } = interaction;
    const user = interaction.options.getUser('user', true);
    const record = config.users[user.id];
    if (!record) return interaction.editReply('This member is not blacklisted.');

    const member = await guild.members.fetch({ user: user.id, force: true }).catch(err => {
      if (err.code === 10007) return null; // Unknown Member: they left
      throw err;
    });
    let lost = 0;
    if (member) {
      const all = await guild.roles.fetch();
      const restore = record.roles.filter(id => all.get(id)?.editable);
      lost = record.roles.length - restore.length;
      const current = [...member.roles.cache.keys()].filter(id => id !== config.roleId && id !== guild.id);
      await member.roles.set([...new Set([...current, ...restore])], `Unblacklisted by ${interaction.user.tag}`);
    }

    for (const [channelId, before] of Object.entries(record.hidden)) {
      const channel = await guild.channels.fetch(channelId).catch(() => null);
      await channel?.permissionOverwrites.edit(user.id, { ViewChannel: before }, { type: OverwriteType.Member })
        .catch(err => console.error(`blacklist show #${channel.name}:`, err.message));
    }
    delete config.users[user.id];
    save();

    const done = !member ? 'Removed ✅ They are not in the server, so no roles were returned.'
      : lost ? `Removed ✅ ${lost} old role(s) were deleted or are above mine.` : 'Removed ✅';
    await announce(interaction, 0x57f287, '✅ Member Unblacklisted', user, [], done);
  }

  async function list(interaction, config) {
    const entries = Object.entries(config.users);
    if (!entries.length) return interaction.editReply('The blacklist is empty.');
    const pages = [''];
    entries.forEach(([id, { reason }], i) => {
      const line = `**${i + 1}.** <@${id}> — ${reason}\n`;
      if (pages.at(-1).length + line.length > 4000) pages.push('');
      pages[pages.length - 1] += line;
    });
    for (const page of pages) {
      const embed = new EmbedBuilder().setColor(0x000000).setTitle(`⛔ Blacklist (${entries.length})`).setDescription(page);
      await sendWebhook(interaction.channel, { embeds: [embed], allowedMentions: { parse: [] } });
    }
    await interaction.editReply('Sent ✅');
  }

  client.on(Events.InteractionCreate, async interaction => {
    if (!interaction.isChatInputCommand() || !interaction.inCachedGuild()) return;
    const name = interaction.commandName;
    if (!commands.some(c => c.name === name)) return;

    let key;
    try {
      await interaction.deferReply({ flags: 64 }); // only the moderator sees the reply
      const needed = name === 'blacklist-setup' ? P.Administrator : P.BanMembers;
      if (!interaction.memberPermissions.has(needed))
        return await interaction.editReply("You don't have permission to use this command.");

      // One change at a time per server, so two commands cannot overwrite each other.
      if (busy.has(interaction.guild.id)) return await interaction.editReply('Another blacklist command is running. Try again.');
      busy.add(key = interaction.guild.id);

      if (name === 'blacklist-setup') return await setup(interaction);
      const config = data[interaction.guild.id];
      if (!config) return await interaction.editReply('Use /blacklist-setup first.');
      await { blacklist: add, unblacklist: remove, 'blacklist-list': list }[name](interaction, config);
    } catch (err) {
      console.error(err);
      await interaction.editReply('Something went wrong. Check that my role is at the top and I have Administrator.').catch(() => {});
    } finally {
      if (key) busy.delete(key);
    }
  });

  // New channels are hidden from the blacklist role too.
  client.on(Events.ChannelCreate, async channel => {
    const config = data[channel.guild?.id];
    if (!config) return;
    try {
      await hideFromRole(channel, config);
    } catch (err) {
      console.error('blacklist new channel:', err.message);
    }
  });

  // Leaving and joining again does not remove the blacklist.
  client.on(Events.GuildMemberAdd, async member => {
    const config = data[member.guild.id];
    const record = config?.users[member.id];
    if (!record) return;
    try {
      const updated = await member.roles.add(config.roleId);
      await hideLeftovers(updated, config, record);
    } catch (err) {
      console.error('blacklist rejoin:', err.message);
    }
  });

  return { commands };
};
