// /copyserver, /restore and /delete: owner-only server backup.
const {
  SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ChannelType,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, Events,
} = require('discord.js');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'backups');
const MAX_FILE = 8 * 1024 * 1024;    // one attachment
const MAX_TOTAL = 150 * 1024 * 1024; // all attachments of one backup
const busy = new Set();

const commands = [
  new SlashCommandBuilder().setName('copyserver').setDescription('Back up the whole server')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addIntegerOption(o => o.setName('messages').setDescription('Messages to save per channel (default 100)')
      .setMinValue(0).setMaxValue(1000)),
  new SlashCommandBuilder().setName('restore').setDescription('Restore the last backup')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('delete').setDescription('Delete ALL channels')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
];

const fileOf = id => path.join(DIR, `${id}.json`);

function load(guildId) {
  try {
    return JSON.parse(fs.readFileSync(fileOf(guildId), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

function save(guildId, data) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(`${fileOf(guildId)}.tmp`, JSON.stringify(data));
  fs.renameSync(`${fileOf(guildId)}.tmp`, fileOf(guildId));
}

// Runs one step; a failure is recorded and the rest carries on.
async function attempt(errors, label, fn) {
  try {
    return await fn();
  } catch (err) {
    errors.push(`${label}: ${err.message}`);
    console.error(label, err.message);
    return null;
  }
}

async function download(url) {
  if (!url) return null;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  return Buffer.from(await res.arrayBuffer()).toString('base64');
}
const buffer = b64 => (b64 ? Buffer.from(b64, 'base64') : null);

async function saveMessages(channel, limit, filesDir, state, errors) {
  const all = [];
  let before;
  while (all.length < limit) {
    const batch = await channel.messages.fetch({ limit: Math.min(100, limit - all.length), before });
    if (!batch.size) break;
    all.push(...batch.values());
    before = batch.last().id;
  }
  const saved = [];
  for (const m of all.reverse()) { // oldest first
    const files = [];
    for (const a of m.attachments.values()) {
      if (a.size > MAX_FILE || state.bytes + a.size > MAX_TOTAL) { state.skipped++; continue; }
      await attempt(errors, `attachment ${a.name}`, async () => {
        const local = `${a.id}${path.extname(a.name ?? '')}`;
        fs.writeFileSync(path.join(filesDir, local), Buffer.from(await download(a.url), 'base64'));
        state.bytes += a.size;
        files.push({ local, name: a.name });
      });
    }
    const embeds = m.embeds.filter(e => (e.data.type ?? 'rich') === 'rich').map(e => e.toJSON());
    if (!m.content && !embeds.length && !files.length) continue;
    saved.push({
      author: m.member?.displayName ?? m.author.displayName ?? m.author.username,
      avatar: m.author.displayAvatarURL({ extension: 'png', size: 128 }),
      content: m.content, embeds, files,
    });
  }
  return saved;
}

async function copyServer(guild, limit, botId) {
  const errors = [];
  const state = { bytes: 0, skipped: 0 };
  await guild.fetch();
  await guild.roles.fetch();
  await guild.channels.fetch();

  // Keep the previous backup, in case this one is taken after an attack.
  const old = load(guild.id);
  if (old) fs.copyFileSync(fileOf(guild.id), path.join(DIR, `${guild.id}.prev.json`));
  const filesDir = path.join(DIR, `${guild.id}_${Date.now()}`);
  fs.mkdirSync(filesDir, { recursive: true });

  const image = (label, url) => attempt(errors, label, () => download(url));
  const data = {
    time: Date.now(),
    filesDir: path.basename(filesDir),
    server: {
      name: guild.name,
      description: guild.description,
      icon: await image('server icon', guild.iconURL({ extension: 'png', size: 1024, forceStatic: false })),
      banner: await image('banner', guild.bannerURL({ extension: 'png', size: 1024 })),
      splash: await image('splash', guild.splashURL({ extension: 'png', size: 1024 })),
      verificationLevel: guild.verificationLevel,
      defaultMessageNotifications: guild.defaultMessageNotifications,
      explicitContentFilter: guild.explicitContentFilter,
      afkChannel: guild.afkChannelId,
      afkTimeout: guild.afkTimeout,
      systemChannel: guild.systemChannelId,
    },
    roles: [], channels: [], emojis: [], stickers: [], members: [], bans: [],
  };

  const roles = [...guild.roles.cache.values()].sort((a, b) => a.position - b.position);
  for (const r of roles) {
    data.roles.push({
      id: r.id, name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable,
      permissions: r.permissions.bitfield.toString(), managed: r.managed,
      everyone: r.id === guild.id, unicodeEmoji: r.unicodeEmoji,
      icon: await image(`icon of role ${r.name}`, r.iconURL({ extension: 'png', size: 256 })),
    });
  }

  const channels = [...guild.channels.cache.values()]
    .filter(c => !c.isThread()).sort((a, b) => a.rawPosition - b.rawPosition);
  for (const c of channels) {
    const item = {
      id: c.id, name: c.name, type: c.type, parent: c.parentId, position: c.rawPosition,
      topic: c.topic ?? null, nsfw: c.nsfw ?? false, slowmode: c.rateLimitPerUser ?? 0,
      bitrate: c.bitrate, userLimit: c.userLimit,
      tags: c.availableTags?.map(t => ({ name: t.name, moderated: t.moderated })),
      overwrites: [...c.permissionOverwrites.cache.values()].map(o => ({
        id: o.id, type: o.type, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString(),
      })),
      webhooks: [], messages: [],
    };
    if (c.fetchWebhooks) {
      await attempt(errors, `webhooks of ${c.name}`, async () => {
        for (const h of (await c.fetchWebhooks()).values()) {
          if (h.type !== 1 || h.owner?.id === botId) continue; // only normal webhooks
          item.webhooks.push({ name: h.name, avatar: await download(h.avatarURL({ extension: 'png' })) });
        }
      });
    }
    if (limit && c.messages) {
      await attempt(errors, `messages of ${c.name}`, async () => {
        item.messages = await saveMessages(c, limit, filesDir, state, errors);
      });
    }
    data.channels.push(item);
  }

  for (const e of (await guild.emojis.fetch()).values()) {
    await attempt(errors, `emoji ${e.name}`, async () => data.emojis.push({
      name: e.name, image: await download(e.imageURL({ extension: e.animated ? 'gif' : 'png' })),
    }));
  }
  for (const s of (await guild.stickers.fetch()).values()) {
    await attempt(errors, `sticker ${s.name}`, async () => data.stickers.push({
      name: s.name, tags: s.tags, description: s.description, format: s.format, image: await download(s.url),
    }));
  }
  await attempt(errors, 'members (needs Server Members Intent)', async () => {
    for (const m of (await guild.members.fetch()).values()) {
      const ids = m.roles.cache.filter(r => r.id !== guild.id && !r.managed).map(r => r.id);
      if (ids.length) data.members.push({ id: m.id, roles: ids });
    }
  });
  await attempt(errors, 'bans', async () => {
    for (const b of (await guild.bans.fetch()).values()) data.bans.push({ id: b.user.id, reason: b.reason });
  });

  save(guild.id, data);
  // Only the current and previous attachment folders are kept.
  const keep = new Set([data.filesDir, old?.filesDir]);
  for (const name of fs.readdirSync(DIR)) {
    if (name.startsWith(`${guild.id}_`) && !keep.has(name)) fs.rmSync(path.join(DIR, name), { recursive: true, force: true });
  }
  return { data, errors, skipped: state.skipped };
}

async function restoreServer(guild, data) {
  const errors = [];
  await guild.roles.fetch();
  await guild.channels.fetch();
  const me = await guild.members.fetchMe();
  const s = data.server;

  for (const [key, value] of Object.entries({
    name: s.name, icon: buffer(s.icon), banner: buffer(s.banner), splash: buffer(s.splash),
    description: s.description, verificationLevel: s.verificationLevel,
    defaultMessageNotifications: s.defaultMessageNotifications,
    explicitContentFilter: s.explicitContentFilter, afkTimeout: s.afkTimeout,
  })) {
    if (value === null || value === undefined) continue;
    if (['name', 'description'].includes(key) && guild[key] === value) continue;
    await attempt(errors, `server ${key}`, () => guild.edit({ [key]: value }));
  }

  // Roles: match by ID, then by name, otherwise create.
  const roleIds = new Map();
  const used = new Set();
  for (const r of data.roles) {
    let role = r.everyone ? guild.roles.everyone
      : guild.roles.cache.get(r.id)
        ?? guild.roles.cache.find(x => x.name === r.name && x.managed === r.managed && !used.has(x.id));
    if (!role && r.managed) continue; // bot roles come back when the bot is added again
    const options = r.everyone ? { permissions: BigInt(r.permissions) } : {
      name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable,
      permissions: BigInt(r.permissions),
    };
    if (!role) role = await attempt(errors, `role ${r.name}`, () => guild.roles.create(options));
    else if (!role.managed && (r.everyone || role.editable)) await attempt(errors, `role ${r.name}`, () => role.edit(options));
    if (!role) continue;
    used.add(role.id);
    roleIds.set(r.id, role.id);
    if (!r.everyone && role.editable && guild.features.includes('ROLE_ICONS') && (r.icon || r.unicodeEmoji)) {
      await attempt(errors, `icon of role ${r.name}`, () =>
        role.edit(r.icon ? { icon: buffer(r.icon) } : { unicodeEmoji: r.unicodeEmoji }));
    }
  }
  // Same order as the backup. Bot and booster roles can't be edited but can be moved.
  // Discord only lets the bot move roles that are below its own highest role.
  await guild.roles.fetch();
  const top = (await guild.members.fetchMe()).roles.highest;
  const movable = [];
  const above = [];
  for (const r of data.roles) { // saved from bottom to top
    const role = !r.everyone && guild.roles.cache.get(roleIds.get(r.id) ?? r.id);
    if (!role || role.id === top.id) continue;
    (role.position < top.position ? movable : above).push(role);
  }
  if (above.length) errors.push(`role order: move my role to the top, I can't move ${above.map(r => r.name).join(', ')}`);
  if (movable.length) await attempt(errors, 'role order', () => guild.roles.setPositions(
    movable.map((role, i) => ({ role: role.id, position: i + 1 }))));

  const community = guild.features.includes('COMMUNITY');
  const channelIds = new Map();
  const usedChannels = new Set();
  const created = new Set();
  const ordered = [...data.channels].sort((a, b) =>
    (b.type === ChannelType.GuildCategory) - (a.type === ChannelType.GuildCategory));
  for (const c of ordered) {
    let type = c.type;
    if (!community && type === ChannelType.GuildAnnouncement) type = ChannelType.GuildText;
    if (!community && type === ChannelType.GuildStageVoice) type = ChannelType.GuildVoice;
    const overwrites = c.overwrites
      .map(o => ({ id: o.type === 0 ? roleIds.get(o.id) : o.id, type: o.type, allow: BigInt(o.allow), deny: BigInt(o.deny) }))
      .filter(o => o.id && (o.type === 0 || guild.members.cache.has(o.id)));
    const voice = type === ChannelType.GuildVoice || type === ChannelType.GuildStageVoice;
    const text = type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement;
    const forum = type === ChannelType.GuildForum || type === ChannelType.GuildMedia;
    const options = {
      name: c.name,
      parent: channelIds.get(c.parent) ?? null,
      permissionOverwrites: overwrites,
      ...(text || forum ? { topic: c.topic ?? '', nsfw: c.nsfw, rateLimitPerUser: c.slowmode } : {}),
      ...(voice ? { bitrate: Math.min(c.bitrate ?? 64000, guild.maximumBitrate), userLimit: c.userLimit } : {}),
    };
    let channel = guild.channels.cache.get(c.id)
      ?? guild.channels.cache.find(x => x.name === c.name && x.type === type && !usedChannels.has(x.id));
    if (channel) {
      await attempt(errors, `channel ${c.name}`, () => channel.edit({ ...options, lockPermissions: false }));
    } else {
      channel = await attempt(errors, `channel ${c.name}`, () => guild.channels.create({
        ...options, type, parent: options.parent ?? undefined,
        ...(forum && c.tags ? { availableTags: c.tags } : {}),
      }));
      if (channel) created.add(channel.id);
    }
    if (!channel) continue;
    usedChannels.add(channel.id);
    channelIds.set(c.id, channel.id);
  }
  await attempt(errors, 'channel order', () => guild.channels.setPositions(
    data.channels.filter(c => channelIds.has(c.id)).map(c => ({ channel: channelIds.get(c.id), position: c.position }))));

  for (const [key, id] of [['afkChannel', s.afkChannel], ['systemChannel', s.systemChannel]]) {
    if (channelIds.has(id)) await attempt(errors, key, () => guild.edit({ [key]: channelIds.get(id) }));
  }

  // Webhooks and messages.
  const filesDir = path.join(DIR, data.filesDir);
  for (const c of data.channels) {
    const channel = guild.channels.cache.get(channelIds.get(c.id));
    if (!channel?.createWebhook) continue;
    if (c.webhooks.length) {
      await attempt(errors, `webhooks of ${c.name}`, async () => {
        const existing = await channel.fetchWebhooks();
        for (const h of c.webhooks) {
          if (!existing.some(x => x.name === h.name)) await channel.createWebhook({ name: h.name, avatar: buffer(h.avatar) });
        }
      });
    }
    // Messages only go into channels that were recreated, so nothing is posted twice.
    if (!c.messages.length || !created.has(channel.id)) continue;
    await attempt(errors, `messages of ${c.name}`, async () => {
      const hook = await channel.createWebhook({ name: 'restore' });
      try {
        for (const m of c.messages) {
          await attempt(errors, `a message in ${c.name}`, () => hook.send({
            username: m.author.replace(/discord|clyde/gi, '***').slice(0, 80) || 'user',
            avatarURL: m.avatar,
            content: m.content ? m.content.slice(0, 2000) : undefined,
            embeds: m.embeds.slice(0, 10),
            files: m.files.map(f => ({ attachment: path.join(filesDir, f.local), name: f.name })),
            allowedMentions: { parse: [] },
          }));
        }
      } finally {
        await hook.delete().catch(() => {});
      }
    });
  }

  for (const e of data.emojis) {
    if (guild.emojis.cache.some(x => x.name === e.name)) continue;
    await attempt(errors, `emoji ${e.name}`, () => guild.emojis.create({ attachment: buffer(e.image), name: e.name }));
  }
  const stickers = await guild.stickers.fetch();
  for (const st of data.stickers) {
    if (stickers.some(x => x.name === st.name)) continue;
    const ext = { 3: 'json', 4: 'gif' }[st.format] ?? 'png';
    await attempt(errors, `sticker ${st.name}`, () => guild.stickers.create({
      file: { attachment: buffer(st.image), name: `sticker.${ext}` },
      name: st.name, tags: st.tags || 'star', description: st.description ?? '',
    }));
  }
  for (const m of data.members) {
    const member = await guild.members.fetch(m.id).catch(() => null);
    if (!member) continue;
    const add = m.roles.map(id => guild.roles.cache.get(roleIds.get(id)))
      .filter(r => r?.editable && !member.roles.cache.has(r.id));
    if (add.length) await attempt(errors, `roles of ${member.user.tag}`, () => member.roles.add(add));
  }
  for (const b of data.bans) {
    await attempt(errors, `ban ${b.id}`, () => guild.bans.create(b.id, { reason: b.reason ?? 'Restored from backup' }));
  }

  // Remember the new IDs so the next restore finds the same roles and channels.
  const newRole = id => roleIds.get(id) ?? id;
  const newChannel = id => channelIds.get(id) ?? id;
  for (const r of data.roles) r.id = newRole(r.id);
  for (const c of data.channels) {
    c.id = newChannel(c.id);
    c.parent = c.parent && newChannel(c.parent);
    for (const o of c.overwrites) if (o.type === 0) o.id = newRole(o.id);
  }
  for (const m of data.members) m.roles = m.roles.map(newRole);
  s.afkChannel = s.afkChannel && newChannel(s.afkChannel);
  s.systemChannel = s.systemChannel && newChannel(s.systemChannel);
  save(guild.id, data);
  return { errors, channelIds };
}

async function deleteChannels(guild) {
  const errors = [];
  const channels = [...(await guild.channels.fetch()).values()];
  for (const c of channels) await attempt(errors, `channel ${c.name}`, () => c.delete('/delete by the owner'));
  // Leave one channel, otherwise there is nowhere to type /restore.
  await attempt(errors, 'new channel', () => guild.channels.create({
    name: 'restore-here',
    permissionOverwrites: [{ id: guild.id, deny: [PermissionFlagsBits.ViewChannel] }],
  }));
  return errors;
}

// Long jobs can outlive the interaction, so fall back to a DM.
async function report(interaction, text, errors = []) {
  const content = [text, ...(errors.length ? [`⚠️ ${errors.length} problems:`, ...errors.slice(0, 10)] : [])]
    .join('\n').slice(0, 1900);
  try {
    await interaction.editReply({ content, components: [] });
  } catch {
    await interaction.user.send(content).catch(() => {});
  }
}

function setup(client, { onRestored }) {
  client.on(Events.InteractionCreate, async interaction => {
    const isCommand = interaction.isChatInputCommand()
      && ['copyserver', 'restore', 'delete'].includes(interaction.commandName);
    const isButton = interaction.isButton() && interaction.customId.startsWith('delete_');
    if ((!isCommand && !isButton) || !interaction.inCachedGuild()) return;
    const { guild } = interaction;

    try {
      if (interaction.user.id !== guild.ownerId)
        return await interaction.reply({ content: 'Only the server owner can use this.', flags: MessageFlags.Ephemeral });

      if (isCommand && interaction.commandName === 'delete') {
        if (!load(guild.id))
          return await interaction.reply({ content: 'Run /copyserver first: there is no backup.', flags: MessageFlags.Ephemeral });
        return await interaction.reply({
          content: `This deletes ALL channels and their messages. Last backup: <t:${Math.floor(load(guild.id).time / 1000)}:R>`,
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('delete_yes').setLabel('Delete all').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('delete_no').setLabel('Cancel').setStyle(ButtonStyle.Secondary))],
          flags: MessageFlags.Ephemeral,
        });
      }
      if (isButton && interaction.customId === 'delete_no')
        return await interaction.update({ content: 'Cancelled.', components: [] });

      if (busy.has(guild.id))
        return await interaction.reply({ content: 'Another job is still running.', flags: MessageFlags.Ephemeral });
      busy.add(guild.id);
      try {
        if (isButton) {
          await interaction.update({ content: 'Deleting...', components: [] });
          const errors = await deleteChannels(guild);
          await report(interaction, 'All channels deleted ✅', errors);
        } else if (interaction.commandName === 'copyserver') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const limit = interaction.options.getInteger('messages') ?? 100;
          const { data, errors, skipped } = await copyServer(guild, limit, client.user.id);
          await report(interaction, `Backup saved ✅ ${data.roles.length} roles, ${data.channels.length} channels, `
            + `${data.channels.reduce((n, c) => n + c.messages.length, 0)} messages`
            + (skipped ? `, ${skipped} big files skipped` : ''), errors);
        } else {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const data = load(guild.id);
          if (!data) return await report(interaction, 'There is no backup. Run /copyserver first.');
          const { errors, channelIds } = await restoreServer(guild, data);
          onRestored(guild.id, channelIds);
          await report(interaction, 'Server restored ✅', errors);
        }
      } finally {
        busy.delete(guild.id);
      }
    } catch (err) {
      console.error(err);
      await report(interaction, `Failed: ${err.message}`);
    }
  });
}

module.exports = { commands, setup, copyServer, restoreServer, deleteChannels };
