// Protection: anti-nuke/raid/spam/link/bot/webhook/mention, filters, verify, locks, backup.
const {
  Events, AuditLogEvent, SlashCommandBuilder, PermissionFlagsBits: P, ChannelType,
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags,
} = require('discord.js');
const path = require('path');

const DANGEROUS = [P.Administrator, P.ManageGuild, P.ManageRoles, P.ManageChannels, P.ManageMessages,
  P.ManageWebhooks, P.KickMembers, P.BanMembers, P.ModerateMembers, P.MentionEveryone];
const INVITE_OR_LINK = /(https?:\/\/|discord\.gg\/|discord(app)?\.com\/invite\/)\S+/i;
const TOGGLES = ['antinuke', 'antiraid', 'antispam', 'antilink', 'antibot', 'antiwebhook', 'antimention'];
const OWNER_ONLY = ['antinuke', 'antibot', 'antiwebhook', 'whitelist', 'restore'];
const NUKE_ACTIONS = [AuditLogEvent.ChannelDelete, AuditLogEvent.ChannelCreate, AuditLogEvent.RoleDelete,
  AuditLogEvent.RoleCreate, AuditLogEvent.MemberBanAdd, AuditLogEvent.MemberKick];

const isDangerous = role => DANGEROUS.some(p => role.permissions.has(p, false));
// A role the invoker and the bot are both allowed to hand out.
const canGive = (i, role) => !role.managed && role.id !== i.guild.id && role.editable &&
  (i.user.id === i.guild.ownerId || i.member.roles.highest.comparePositionTo(role) > 0);

module.exports = function guard({ client, loadJson, saveJson, sendWebhook }) {
  const FILE = path.join(__dirname, 'guard.json');
  const BACKUPS = path.join(__dirname, 'backups.json');
  const data = loadJson(FILE);
  const save = () => saveJson(FILE, data);
  const conf = id => (data[id] ??= { on: {}, white: [], words: [], locked: {} });
  const trusted = (guild, id) => id === guild.ownerId || id === client.user.id || conf(guild.id).white.includes(id);
  const on = (event, fn) => client.on(event, (...a) => Promise.resolve(fn(...a)).catch(e => console.error('guard:', e.message)));

  // Counts hits per key inside a time window.
  const hits = new Map();
  const count = (key, ms) => {
    const now = Date.now();
    const list = [...(hits.get(key) ?? []).filter(t => now - t < ms), now];
    hits.set(key, list);
    return list.length;
  };

  const make = (name, description, permission = P.Administrator) => new SlashCommandBuilder()
    .setName(name).setDescription(description).setDefaultMemberPermissions(permission);
  const choice = (o, name, values) => o.setName(name).setDescription(name).setRequired(true)
    .addChoices(...values.map(v => ({ name: v, value: v })));

  const commands = [
    ...TOGGLES.map(n => make(n, `Turn ${n} on or off`).addStringOption(o => choice(o, 'state', ['on', 'off']))),
    make('whitelist', 'People the protection ignores')
      .addStringOption(o => choice(o, 'action', ['add', 'remove', 'list']))
      .addUserOption(o => o.setName('user').setDescription('User')),
    make('badwords', 'Banned words filter', P.ManageGuild)
      .addStringOption(o => choice(o, 'action', ['add', 'remove', 'list']))
      .addStringOption(o => o.setName('word').setDescription('Word').setMaxLength(50)),
    make('account-age', 'Kick accounts younger than this many days (0 = off)')
      .addIntegerOption(o => o.setName('days').setDescription('Days').setRequired(true).setMinValue(0).setMaxValue(365)),
    make('verify', 'Post a verification button')
      .addChannelOption(o => o.setName('channel').setDescription('Channel').setRequired(true).addChannelTypes(ChannelType.GuildText))
      .addRoleOption(o => o.setName('role').setDescription('Role given after verifying').setRequired(true)),
    make('dangerous-perms', 'Report roles and bots with dangerous permissions'),
    make('lock', 'Lock this channel', P.ManageChannels),
    make('unlock', 'Unlock this channel', P.ManageChannels),
    make('lockdown', 'Lock all text channels'),
    make('unlockdown', 'Undo /lockdown'),
    make('backup', 'Save roles and channels'),
    make('restore', 'Recreate missing roles and channels from the backup'),
  ];

  // ---- locks ----
  async function lock(channel) {
    const c = conf(channel.guild.id);
    if (channel.id in c.locked) return false;
    const ow = channel.permissionOverwrites.cache.get(channel.guild.id);
    const before = ow?.allow.has(P.SendMessages) ? true : ow?.deny.has(P.SendMessages) ? false : null;
    await channel.permissionOverwrites.edit(channel.guild.id, { SendMessages: false });
    c.locked[channel.id] = before;
    save();
    return true;
  }
  async function unlock(channel) {
    const c = conf(channel.guild.id);
    if (!(channel.id in c.locked)) return false;
    await channel.permissionOverwrites.edit(channel.guild.id, { SendMessages: c.locked[channel.id] });
    delete c.locked[channel.id];
    save();
    return true;
  }
  async function lockAll(guild, fn) {
    let n = 0;
    for (const ch of (await guild.channels.fetch()).values()) {
      if (ch?.type !== ChannelType.GuildText) continue;
      if (await fn(ch).catch(() => false)) n++;
    }
    return n;
  }

  // ---- backup ----
  async function backup(guild) {
    const roles = [...(await guild.roles.fetch()).values()]
      .filter(r => !r.managed && r.id !== guild.id).sort((a, b) => a.position - b.position)
      .map(r => ({ name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: r.permissions.bitfield.toString() }));
    const channels = [...(await guild.channels.fetch()).values()].filter(Boolean)
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .map(c => ({
        name: c.name, type: c.type, parent: c.parent?.name ?? null, topic: c.topic ?? null, nsfw: c.nsfw ?? false,
        overwrites: [...c.permissionOverwrites.cache.values()].map(o => ({
          role: o.type === 0 ? (o.id === guild.id ? '@everyone' : guild.roles.cache.get(o.id)?.name) : null,
          member: o.type === 1 ? o.id : null,
          allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString(),
        })),
      }));
    const all = loadJson(BACKUPS);
    all[guild.id] = { time: Date.now(), roles, channels };
    saveJson(BACKUPS, all);
    return `Saved ${roles.length} roles and ${channels.length} channels ✅`;
  }

  // Only adds what is missing; nothing is deleted or overwritten.
  async function restore(guild) {
    const saved = loadJson(BACKUPS)[guild.id];
    if (!saved) return 'No backup yet. Use /backup first.';
    await guild.roles.fetch();
    await guild.channels.fetch();
    let made = 0, failed = 0;
    const roleByName = n => (n === '@everyone' ? guild.roles.everyone : guild.roles.cache.find(r => r.name === n));
    for (const r of saved.roles) {
      if (roleByName(r.name)) continue;
      await guild.roles.create({ name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: BigInt(r.permissions) })
        .then(() => made++, () => failed++);
    }
    const ordered = [...saved.channels].sort((a, b) => (b.type === ChannelType.GuildCategory) - (a.type === ChannelType.GuildCategory));
    for (const c of ordered) {
      const parent = c.parent ? guild.channels.cache.find(x => x.type === ChannelType.GuildCategory && x.name === c.parent) : null;
      if (guild.channels.cache.some(x => x.name === c.name && x.type === c.type && (x.parent?.name ?? null) === c.parent)) continue;
      const permissionOverwrites = c.overwrites.map(o => ({
        id: o.member ?? roleByName(o.role)?.id, type: o.member ? 1 : 0, allow: BigInt(o.allow), deny: BigInt(o.deny),
      })).filter(o => o.id);
      await guild.channels.create({ name: c.name, type: c.type, parent: parent?.id, topic: c.topic ?? undefined, nsfw: c.nsfw, permissionOverwrites })
        .then(() => made++, () => failed++);
    }
    return `Restored ${made} items${failed ? `, ${failed} failed` : ''} ✅`;
  }

  async function run(i) {
    const { commandName: name, guild, options: o } = i;
    const c = conf(guild.id);
    if (OWNER_ONLY.includes(name) && i.user.id !== guild.ownerId) return 'Only the server owner can use this.';
    if (TOGGLES.includes(name)) {
      c.on[name] = o.getString('state') === 'on';
      save();
      return `${name}: ${c.on[name] ? 'on ✅' : 'off'}`;
    }
    if (name === 'whitelist' || name === 'badwords') {
      const key = name === 'whitelist' ? 'white' : 'words';
      const action = o.getString('action');
      if (action === 'list') return c[key].map(x => (key === 'white' ? `<@${x}>` : x)).join('، ').slice(0, 1900) || 'Empty.';
      const value = key === 'white' ? o.getUser('user')?.id : o.getString('word')?.toLowerCase().trim();
      if (!value) return `Choose the ${key === 'white' ? 'user' : 'word'}.`;
      c[key] = c[key].filter(x => x !== value);
      if (action === 'add') c[key].push(value);
      save();
      return 'Done ✅';
    }
    if (name === 'account-age') {
      c.age = o.getInteger('days');
      save();
      return c.age ? `Accounts younger than ${c.age} days will be kicked ✅` : 'Account age check is off.';
    }
    if (name === 'verify') {
      const role = o.getRole('role');
      if (!canGive(i, role) || isDangerous(role)) return 'That role cannot be given out (too high, or it has staff permissions).';
      await sendWebhook(o.getChannel('channel'), {
        content: 'Press the button to verify ✅',
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder()
          .setCustomId(`x_verify:${role.id}`).setLabel('Verify').setStyle(ButtonStyle.Success))],
      }, guild);
      c.verifyRole = role.id;
      save();
      return 'Verification panel sent ✅';
    }
    if (name === 'dangerous-perms') {
      const roles = [...(await guild.roles.fetch()).values()].filter(isDangerous).sort((a, b) => b.position - a.position);
      const text = roles.map(r => `<@&${r.id}>${r.managed ? ' (bot)' : ''}: ${r.permissions.has(P.Administrator) ? 'Administrator' : r.permissions.toArray().filter(p => DANGEROUS.includes(P[p])).join(', ')}`).join('\n');
      return { embeds: [new EmbedBuilder().setColor(0xed4245).setTitle('Dangerous permissions').setDescription(text.slice(0, 4000) || 'None.')] };
    }
    if (name === 'lock') return (await lock(i.channel)) ? 'Channel locked 🔒' : 'Already locked.';
    if (name === 'unlock') return (await unlock(i.channel)) ? 'Channel unlocked 🔓' : 'This channel was not locked by me.';
    if (name === 'lockdown') return `Locked ${await lockAll(guild, lock)} channels 🔒`;
    if (name === 'unlockdown') return `Unlocked ${await lockAll(guild, unlock)} channels 🔓`;
    if (name === 'backup') return backup(guild);
    return restore(guild);
  }

  const names = new Set(commands.map(c => c.name));
  client.on(Events.InteractionCreate, async i => {
    const verify = i.isButton() && i.customId.startsWith('x_verify:');
    if (!i.inCachedGuild() || !(verify || (i.isChatInputCommand() && names.has(i.commandName)))) return;
    try {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      if (verify) {
        const role = i.guild.roles.cache.get(i.customId.split(':')[1]);
        if (!role || isDangerous(role)) return await i.editReply('This panel no longer works.');
        await i.member.roles.add(role);
        return await i.editReply('Verified ✅');
      }
      if (!i.memberPermissions.has(commands.find(c => c.name === i.commandName).default_member_permissions
        ? BigInt(commands.find(c => c.name === i.commandName).default_member_permissions) : 0n))
        return await i.editReply("You don't have permission to use this command.");
      await i.editReply(await run(i));
    } catch (err) {
      console.error(err);
      if (i.deferred) await i.editReply('Something went wrong. Check my permissions and role position.').catch(() => {});
    }
  });

  // ---- anti-nuke / anti-webhook ----
  on(Events.GuildAuditLogEntryCreate, async (entry, guild) => {
    const c = conf(guild.id);
    const id = entry.executorId;
    if (!id || trusted(guild, id)) return;
    if (entry.action === AuditLogEvent.WebhookCreate && c.on.antiwebhook)
      await (await client.fetchWebhook(entry.targetId)).delete('anti-webhook');
    if (!c.on.antinuke || !NUKE_ACTIONS.includes(entry.action) || count(`nuke:${guild.id}:${id}`, 10_000) < 3) return;
    const member = await guild.members.fetch(id);
    if (member.user.bot) return member.kick('anti-nuke');
    await member.roles.remove(member.roles.cache.filter(r => r.editable && isDangerous(r)), 'anti-nuke');
  });

  // ---- joins ----
  on(Events.GuildMemberAdd, async member => {
    const { guild, user } = member;
    const c = conf(guild.id);
    if (user.bot) {
      if (!c.on.antibot) return;
      const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.BotAdd, limit: 5 });
      const adder = logs.entries.find(e => e.targetId === user.id)?.executorId;
      if (!adder || !trusted(guild, adder)) await member.kick('anti-bot');
      return;
    }
    if (c.age && Date.now() - user.createdTimestamp < c.age * 86_400_000) return member.kick('account too new');
    if (c.on.antiraid && count(`raid:${guild.id}`, 10_000) >= 8) await lockAll(guild, lock);
  });

  // ---- messages ----
  on(Events.MessageCreate, async message => {
    const { guild, member, author } = message;
    if (!guild || !member || author.bot || trusted(guild, author.id) || member.permissions.has(P.ManageMessages)) return;
    const c = conf(guild.id);
    const text = message.content.toLowerCase();
    const punish = async minutes => {
      await message.delete().catch(() => {});
      if (minutes && member.moderatable) await member.timeout(minutes * 60_000, 'auto protection');
    };
    if (c.on.antimention && (/@(everyone|here)/.test(text) || message.mentions.users.size + message.mentions.roles.size >= 5)) return punish(10);
    if (c.on.antilink && INVITE_OR_LINK.test(text)) return punish(0);
    if (c.words.some(w => text.includes(w))) return punish(0);
    if (c.on.antispam && count(`spam:${guild.id}:${author.id}`, 5_000) >= 6) return punish(5);
  });

  return { commands };
};
