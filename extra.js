// Management and community commands.
const {
  Events, AuditLogEvent, SlashCommandBuilder, PermissionFlagsBits: P, ChannelType,
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags,
} = require('discord.js');
const path = require('path');

const STAFF = [P.Administrator, P.ManageGuild, P.ManageRoles, P.ManageChannels, P.ManageMessages,
  P.ManageWebhooks, P.KickMembers, P.BanMembers, P.ModerateMembers, P.MentionEveryone];
const PUBLIC = ['suggest', 'level', 'leaderboard', 'userinfo', 'serverinfo'];
const levelOf = xp => Math.floor(Math.sqrt(xp / 100));
const ts = ms => `<t:${Math.floor(ms / 1000)}:R>`;
const embed = (title, text) => ({ embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle(title).setDescription(text.slice(0, 4000) || '—')], allowedMentions: { parse: [] } });

module.exports = function extra({ client, loadJson, saveJson }) {
  const FILE = path.join(__dirname, 'extra.json');
  const data = loadJson(FILE);
  const save = () => saveJson(FILE, data);
  const conf = id => (data[id] ??= { notes: {}, history: {}, xp: {}, giveaways: {}, temp: [] });
  const on = (event, fn) => client.on(event, (...a) => Promise.resolve(fn(...a)).catch(e => console.error('extra:', e.message)));

  const perms = {};
  const make = (name, description, permission) => {
    const c = new SlashCommandBuilder().setName(name).setDescription(description);
    if (permission) { c.setDefaultMemberPermissions(permission); perms[name] = permission; }
    return c;
  };
  const user = (o, required = true) => o.setName('user').setDescription('Member').setRequired(required);
  const role = o => o.setName('role').setDescription('Role').setRequired(true);
  const text = (name, max, required = true) => o => o.setName(name).setDescription(name).setRequired(required).setMaxLength(max);
  const int = (name, min, max) => o => o.setName(name).setDescription(name).setRequired(true).setMinValue(min).setMaxValue(max);
  const channel = (o, type = ChannelType.GuildText) => o.setName('channel').setDescription('Channel').setRequired(true).addChannelTypes(type);

  const commands = [
    make('clear', 'Delete recent messages', P.ManageMessages).addIntegerOption(int('amount', 1, 100)),
    make('slowmode', 'Set slowmode in this channel', P.ManageChannels).addIntegerOption(int('seconds', 0, 21600)),
    make('untimeout', 'Remove a timeout', P.ModerateMembers).addUserOption(o => user(o)),
    make('unban', 'Unban a user', P.BanMembers).addStringOption(text('user-id', 25)),
    make('role-add', 'Give a role', P.ManageRoles).addUserOption(o => user(o)).addRoleOption(role),
    make('role-remove', 'Remove a role', P.ManageRoles).addUserOption(o => user(o)).addRoleOption(role),
    make('autorole', 'Role given to new members', P.Administrator).addRoleOption(role),
    make('userinfo', 'Member information').addUserOption(o => user(o, false)),
    make('serverinfo', 'Server information'),
    make('note', 'Private staff notes', P.ModerateMembers).addUserOption(o => user(o)).addStringOption(text('text', 300, false)),
    make('history', 'Punishment history', P.ModerateMembers).addUserOption(o => user(o)),
    make('staff-stats', 'Most active moderators', P.ManageGuild),
    make('announce', 'Send an announcement', P.ManageGuild).addChannelOption(o => channel(o))
      .addStringOption(text('title', 200)).addStringOption(text('text', 2000)).addStringOption(text('image', 500, false)),
    make('giveaway', 'Start a giveaway', P.ManageGuild).addStringOption(text('prize', 200))
      .addIntegerOption(int('minutes', 1, 10080)).addIntegerOption(int('winners', 1, 20)),
    make('poll', 'Start a poll', P.ManageMessages).addStringOption(text('question', 300))
      .addStringOption(text('choices', 500)).addIntegerOption(int('hours', 1, 168)),
    make('suggest', 'Send a suggestion').addStringOption(text('text', 1500)),
    make('level', 'Show a level').addUserOption(o => user(o, false)),
    make('leaderboard', 'Top members'),
    make('tempvoice', 'Voice channel that creates private rooms', P.Administrator).addChannelOption(o => channel(o, ChannelType.GuildVoice)),
  ];

  // Same rule as /ban: staff cannot act on someone at or above them.
  const outranks = (i, member) => i.user.id === i.guild.ownerId ||
    (member.id !== i.guild.ownerId && i.member.roles.highest.comparePositionTo(member.roles.highest) > 0);
  const canGive = (i, r) => !r.managed && r.id !== i.guild.id && r.editable &&
    (i.user.id === i.guild.ownerId || i.member.roles.highest.comparePositionTo(r) > 0);

  async function run(i) {
    const { commandName: name, guild, options: o } = i;
    const c = conf(guild.id);
    const target = o.getUser('user') ?? i.user;
    if (name === 'clear') return `Deleted ${(await i.channel.bulkDelete(o.getInteger('amount'), true)).size} messages ✅ (older than 14 days cannot be deleted)`;
    if (name === 'slowmode') { await i.channel.setRateLimitPerUser(o.getInteger('seconds')); return 'Slowmode updated ✅'; }
    if (name === 'untimeout') {
      const m = await guild.members.fetch(target.id);
      if (!outranks(i, m)) return "This member's role is higher than or equal to yours.";
      await m.timeout(null, i.user.tag);
      return 'Timeout removed ✅';
    }
    if (name === 'unban') { await guild.bans.remove(o.getString('user-id').trim(), i.user.tag); return 'Unbanned ✅'; }
    if (name === 'role-add' || name === 'role-remove') {
      const r = o.getRole('role');
      const m = await guild.members.fetch(target.id);
      if (!canGive(i, r) || (m.id !== i.user.id && !outranks(i, m))) return 'You or I are not high enough for that.';
      await m.roles[name === 'role-add' ? 'add' : 'remove'](r, i.user.tag);
      return 'Done ✅';
    }
    if (name === 'autorole') {
      const r = o.getRole('role');
      if (!canGive(i, r) || STAFF.some(p => r.permissions.has(p, false))) return 'That role cannot be automatic (too high, or it has staff permissions).';
      c.autorole = r.id; save();
      return 'Autorole saved ✅';
    }
    if (name === 'userinfo') {
      const m = await guild.members.fetch(target.id).catch(() => null);
      return embed(target.tag, `ID: \`${target.id}\`\nAccount created: ${ts(target.createdTimestamp)}` +
        (m ? `\nJoined: ${ts(m.joinedTimestamp)}\nHighest role: ${m.roles.highest}` : ''));
    }
    if (name === 'serverinfo') return embed(guild.name, `Owner: <@${guild.ownerId}>\nMembers: ${guild.memberCount}\nChannels: ${guild.channels.cache.size}\nRoles: ${guild.roles.cache.size}\nCreated: ${ts(guild.createdTimestamp)}\nBoosts: ${guild.premiumSubscriptionCount}`);
    if (name === 'note') {
      const note = o.getString('text');
      const list = (c.notes[target.id] ??= []);
      if (note) { list.push(`${ts(Date.now())} <@${i.user.id}>: ${note}`); save(); return 'Note saved ✅'; }
      return embed(`Notes: ${target.tag}`, list.slice(-10).join('\n') || 'No notes.');
    }
    if (name === 'history') {
      const warns = loadJson(path.join(__dirname, 'warns.json'))[`${guild.id}:${target.id}`] ?? [];
      const lines = [...(c.history[target.id] ?? []), ...warns.map(w => ({ time: w.time * 1000, type: 'Warn', by: `<@${w.moderator}>`, reason: w.reason }))]
        .sort((a, b) => b.time - a.time).slice(0, 15).map(h => `${ts(h.time)} **${h.type}** by ${h.by}: ${(h.reason ?? '—').slice(0, 150)}`);
      return embed(`History: ${target.tag}`, lines.join('\n') || 'Clean record.');
    }
    if (name === 'staff-stats') {
      const total = {};
      for (const h of Object.values(c.history).flat()) total[h.by] = (total[h.by] ?? 0) + 1;
      for (const [key, list] of Object.entries(loadJson(path.join(__dirname, 'warns.json'))))
        if (key.startsWith(`${guild.id}:`)) for (const w of list) total[`<@${w.moderator}>`] = (total[`<@${w.moderator}>`] ?? 0) + 1;
      return embed('Staff stats', Object.entries(total).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([by, n], x) => `**${x + 1}.** ${by}: ${n}`).join('\n') || 'No actions yet.');
    }
    if (name === 'announce') {
      const image = o.getString('image');
      const e = new EmbedBuilder().setColor(0x5865f2).setTitle(o.getString('title')).setDescription(o.getString('text').replaceAll('\\n', '\n'));
      if (image) e.setImage(image);
      await o.getChannel('channel').send({ embeds: [e] });
      return 'Sent ✅';
    }
    if (name === 'giveaway') {
      const ends = Date.now() + o.getInteger('minutes') * 60_000;
      const g = { prize: o.getString('prize'), winners: o.getInteger('winners'), ends, channel: i.channelId, users: [] };
      const message = await i.channel.send({
        ...embed('🎉 Giveaway', `**${g.prize}**\nWinners: ${g.winners}\nEnds ${ts(ends)}`),
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('x_join').setLabel('Join 🎉').setStyle(ButtonStyle.Primary))],
      });
      c.giveaways[message.id] = g; save();
      return 'Giveaway started ✅';
    }
    if (name === 'poll') {
      const answers = o.getString('choices').split('|').map(s => s.trim().slice(0, 55)).filter(Boolean);
      if (answers.length < 2 || answers.length > 10) return 'Write 2 to 10 choices separated by |';
      await i.channel.send({ poll: { question: { text: o.getString('question') }, answers: answers.map(a => ({ text: a })), duration: o.getInteger('hours'), allowMultiselect: false } });
      return 'Poll sent ✅';
    }
    if (name === 'suggest') {
      const message = await i.channel.send(embed('💡 Suggestion', `${o.getString('text')}\n\nBy <@${i.user.id}>`));
      await message.react('👍'); await message.react('👎');
      return 'Suggestion sent ✅';
    }
    if (name === 'level') return `<@${target.id}>: level ${levelOf(c.xp[target.id] ?? 0)} (${c.xp[target.id] ?? 0} XP)`;
    if (name === 'leaderboard') return embed('Leaderboard', Object.entries(c.xp).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, xp], x) => `**${x + 1}.** <@${id}> — level ${levelOf(xp)} (${xp} XP)`).join('\n') || 'No data yet.');
    c.hub = o.getChannel('channel').id; save();
    return 'Temp voice ready ✅';
  }

  const names = new Set(commands.map(c => c.name));
  client.on(Events.InteractionCreate, async i => {
    const join = i.isButton() && i.customId === 'x_join';
    if (!i.inCachedGuild() || !(join || (i.isChatInputCommand() && names.has(i.commandName)))) return;
    try {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      if (join) {
        const g = conf(i.guild.id).giveaways[i.message.id];
        if (!g) return await i.editReply('This giveaway has ended.');
        if (!g.users.includes(i.user.id)) { g.users.push(i.user.id); save(); }
        return await i.editReply('You are in 🎉');
      }
      if (!PUBLIC.includes(i.commandName) && !i.memberPermissions.has(perms[i.commandName]))
        return await i.editReply("You don't have permission to use this command.");
      await i.editReply(await run(i));
    } catch (err) {
      console.error(err);
      if (i.deferred) await i.editReply('Something went wrong. Check my permissions and role position.').catch(() => {});
    }
  });

  // Draw giveaway winners; saved to file so a restart does not lose them.
  setInterval(async () => {
    for (const c of Object.values(data)) for (const [id, g] of Object.entries(c.giveaways)) {
      if (g.ends > Date.now()) continue;
      delete c.giveaways[id]; save();
      const pool = [...g.users];
      const won = [];
      while (pool.length && won.length < g.winners) won.push(`<@${pool.splice(Math.floor(Math.random() * pool.length), 1)[0]}>`);
      await client.channels.fetch(g.channel)
        .then(ch => ch.send(won.length ? `🎉 ${won.join(' ')} won **${g.prize}**` : `No one joined the giveaway for **${g.prize}**.`))
        .catch(e => console.error('giveaway:', e.message));
    }
  }, 15_000);

  on(Events.GuildAuditLogEntryCreate, (entry, guild) => {
    const timeout = entry.action === AuditLogEvent.MemberUpdate && entry.changes.some(x => x.key === 'communication_disabled_until' && x.new);
    const type = entry.action === AuditLogEvent.MemberBanAdd ? 'Ban' : entry.action === AuditLogEvent.MemberKick ? 'Kick' : timeout ? 'Timeout' : null;
    if (!type) return;
    // MARK-1's own commands put the moderator's name at the start of the reason.
    const own = entry.executorId === client.user.id && /^([^:]+): (.*)$/s.exec(entry.reason ?? '');
    (conf(guild.id).history[entry.targetId] ??= []).push({ time: Date.now(), type, by: own ? own[1] : `<@${entry.executorId}>`, reason: own ? own[2] : entry.reason });
    save();
  });

  const cooldown = new Map();
  let dirty = false;
  on(Events.MessageCreate, message => {
    if (!message.guild || message.author.bot) return;
    const key = `${message.guild.id}:${message.author.id}`;
    if (Date.now() - (cooldown.get(key) ?? 0) < 60_000) return;
    cooldown.set(key, Date.now());
    const c = conf(message.guild.id);
    c.xp[message.author.id] = (c.xp[message.author.id] ?? 0) + 15 + Math.floor(Math.random() * 11);
    dirty = true;
  });
  setInterval(() => { if (dirty) { dirty = false; save(); } }, 60_000);

  on(Events.GuildMemberAdd, async member => {
    const id = data[member.guild.id]?.autorole;
    const r = id && member.guild.roles.cache.get(id);
    if (r && !member.user.bot && !STAFF.some(p => r.permissions.has(p, false))) await member.roles.add(r);
  });

  on(Events.VoiceStateUpdate, async (old, now) => {
    const c = conf(now.guild.id);
    if (c.hub && now.channelId === c.hub && old.channelId !== c.hub && now.member) {
      const room = await now.guild.channels.create({
        name: `🔊 ${now.member.displayName}`, type: ChannelType.GuildVoice, parent: now.channel.parentId,
      });
      c.temp.push(room.id); save();
      await now.setChannel(room).catch(() => room.delete());
    }
    if (old.channel && c.temp.includes(old.channelId) && old.channel.members.size === 0) {
      c.temp = c.temp.filter(x => x !== old.channelId); save();
      await old.channel.delete().catch(() => {});
    }
  });

  return { commands };
};
