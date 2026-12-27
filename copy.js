// /copyserver saves the whole server to backups/<guildId>.json and /restore brings it back.
const {
  Events, SlashCommandBuilder, PermissionFlagsBits: P, ChannelType, MessageFlags, GatewayIntentBits,
} = require('discord.js');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'backups');
const BOT_OWNER = 'bommy.77';
const MAX_FILE = 8 * 1024 * 1024;      // one attachment
const MAX_FILES = 100 * 1024 * 1024;   // all attachments in one copy (hosting disk space)
const TEXT_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildStageVoice];
const HAS_THREADS = [ChannelType.GuildForum, ChannelType.GuildMedia];

module.exports = function copyServer({ client }) {
  const busy = new Set();
  const commands = [
    new SlashCommandBuilder().setName('copyserver').setDescription('نسخ السيرفر كامل')
      .setDefaultMemberPermissions(P.Administrator),
    new SlashCommandBuilder().setName('restore').setDescription('إرجاع السيرفر من آخر /copyserver')
      .setDefaultMemberPermissions(P.Administrator)
      .addBooleanOption(o => o.setName('delete_new').setDescription('حذف الرتب والرومات الي انضافت بعد النسخة'))
      .addBooleanOption(o => o.setName('messages').setDescription('إرجاع رسائل الويب هوك (الافتراضي: نعم)')),
  ];

  const fileOf = id => path.join(DIR, `${id}.json`);
  function write(id, data) {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(`${fileOf(id)}.tmp`, JSON.stringify(data));
    fs.renameSync(`${fileOf(id)}.tmp`, fileOf(id));
  }

  async function download(url) {
    if (!url) return null;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) return null;
      return Buffer.from(await res.arrayBuffer()).toString('base64');
    } catch {
      return null;
    }
  }
  const buffer = b64 => (b64 ? Buffer.from(b64, 'base64') : null);
  const imageUrl = (obj, method) => obj[method]?.({ size: 4096, extension: obj[method.replace('URL', '')]?.startsWith?.('a_') ? 'gif' : 'png' });

  // All messages of a channel, newest first.
  async function* history(channel) {
    let before;
    for (;;) {
      const batch = await channel.messages.fetch({ limit: 100, before, cache: false });
      if (!batch.size) return;
      yield* batch.values();
      before = batch.lastKey();
      if (batch.size < 100) return;
    }
  }

  const overwrites = (guild, channel) => [...channel.permissionOverwrites.cache.values()].map(o => ({
    id: o.id, type: o.type, name: o.type === 0 ? guild.roles.cache.get(o.id)?.name ?? null : null,
    allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString(),
  }));

  // ---- copy ----
  async function copy(guild, progress) {
    await guild.fetch();
    await progress('⏳ أنسخ الرتب...');
    const roles = [];
    for (const r of [...(await guild.roles.fetch()).values()].sort((a, b) => a.position - b.position)) {
      roles.push({
        id: r.id, name: r.name, position: r.position, managed: r.managed, everyone: r.id === guild.id,
        color: r.color, colors: r.colors ?? null, hoist: r.hoist, mentionable: r.mentionable,
        permissions: r.permissions.bitfield.toString(), unicodeEmoji: r.unicodeEmoji ?? null,
        icon: await download(r.icon ? r.iconURL({ size: 256, extension: 'png' }) : null),
      });
    }

    await progress('⏳ أنسخ الرومات...');
    const channels = [...(await guild.channels.fetch()).values()].filter(c => c && !c.isThread())
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .map(c => ({
        id: c.id, name: c.name, type: c.type, position: c.rawPosition, parentId: c.parentId,
        topic: c.topic ?? null, nsfw: c.nsfw ?? false, slowmode: c.rateLimitPerUser ?? 0,
        bitrate: c.bitrate ?? null, userLimit: c.userLimit ?? null, rtcRegion: c.rtcRegion ?? null,
        videoQualityMode: c.videoQualityMode ?? null,
        archive: c.defaultAutoArchiveDuration ?? null,
        tags: c.availableTags?.map(t => ({ name: t.name, moderated: t.moderated, emoji: t.emoji?.id ? { id: t.emoji.id } : t.emoji })) ?? null,
        reaction: c.defaultReactionEmoji ?? null, sortOrder: c.defaultSortOrder ?? null,
        layout: c.defaultForumLayout ?? null, threadSlowmode: c.defaultThreadRateLimitPerUser ?? null,
        overwrites: overwrites(guild, c),
      }));

    let used = 0, total = 0, skipped = 0, unreadable = 0;
    const messages = {};
    for (const [n, c] of channels.entries()) {
      if (!TEXT_TYPES.includes(c.type)) continue;
      await progress(`⏳ أنسخ رسائل الويب هوك (${n + 1}/${channels.length}) — ${total} رسالة`);
      const list = [];
      try {
        for await (const m of history(guild.channels.cache.get(c.id))) {
          if (!m.webhookId || m.interactionMetadata) continue; // slash command replies are not webhooks
          const files = [];
          for (const a of m.attachments.values()) {
            const data = a.size <= MAX_FILE && used + a.size <= MAX_FILES ? await download(a.url) : null;
            if (!data) { skipped++; continue; }
            used += a.size;
            files.push({ name: a.name, data });
          }
          list.push({
            id: m.id, content: m.content, username: m.author.username,
            avatar: m.author.displayAvatarURL({ extension: 'png', size: 256 }),
            embeds: m.embeds.filter(e => !e.data.type || e.data.type === 'rich').map(e => e.toJSON()),
            components: m.components.map(x => x.toJSON()),
            pinned: m.pinned, files,
          });
        }
      } catch (err) {
        unreadable++;
        console.error(`copyserver #${c.name}:`, err.message);
      }
      if (list.length) messages[c.id] = list.reverse(); // oldest first
      total += list.length;
    }

    const data = {
      version: 1, time: Date.now(),
      guild: {
        name: guild.name, description: guild.description,
        icon: await download(imageUrl(guild, 'iconURL')),
        banner: await download(imageUrl(guild, 'bannerURL')),
        splash: await download(imageUrl(guild, 'splashURL')),
        verificationLevel: guild.verificationLevel,
        notifications: guild.defaultMessageNotifications,
        contentFilter: guild.explicitContentFilter,
        afkChannelId: guild.afkChannelId, afkTimeout: guild.afkTimeout,
        systemChannelId: guild.systemChannelId,
      },
      roles, channels, messages,
    };
    // Keep the copy before this one, in case this one was taken after a raid.
    if (fs.existsSync(fileOf(guild.id))) fs.copyFileSync(fileOf(guild.id), `${fileOf(guild.id)}.old`);
    write(guild.id, data);

    const notes = [];
    if (!client.options.intents?.has(GatewayIntentBits.MessageContent))
      notes.push('⚠️ فعّل Message Content Intent من Developer Portal وشغّل البوت من جديد، وإلا الرسائل تنحفظ فارغة.');
    if (skipped) notes.push(`⚠️ ${skipped} ملف ما انحفظ (أكبر من 8MB أو امتلى حد 100MB).`);
    if (unreadable) notes.push(`⚠️ ${unreadable} روم ما كدرت أقرا رسائله.`);
    return [`✅ انحفظ: ${roles.length} رتبة، ${channels.length} روم، ${total} رسالة ويب هوك.`, ...notes].join('\n');
  }

  // ---- restore ----
  async function restore(guild, data, { deleteNew, withMessages, keep }, progress) {
    let failed = 0;
    const attempt = async (what, fn) => {
      try {
        return await fn();
      } catch (err) {
        failed++;
        console.error(`restore ${what}:`, err.message);
        return null;
      }
    };
    const roleIds = new Map(), channelIds = new Map(); // saved id -> current id

    await progress('⏳ أرجع اسم السيرفر والصورة...');
    const g = data.guild;
    await attempt('name', () => guild.setName(g.name));
    if (g.icon) await attempt('icon', () => guild.setIcon(buffer(g.icon)));
    // These need a boost level or Community, so each is tried alone.
    if (g.description !== guild.description) await attempt('bio', () => guild.edit({ description: g.description }));
    if (g.banner) await attempt('banner', () => guild.setBanner(buffer(g.banner)));
    if (g.splash) await attempt('splash', () => guild.setSplash(buffer(g.splash)));
    await attempt('settings', () => guild.edit({
      verificationLevel: g.verificationLevel, defaultMessageNotifications: g.notifications,
      explicitContentFilter: g.contentFilter,
    }));

    await progress('⏳ أرجع الرتب...');
    await guild.roles.fetch();
    const me = await guild.members.fetchMe();
    const taken = new Set();
    const canIcon = guild.features.includes('ROLE_ICONS');
    for (const r of data.roles) {
      let role = r.everyone ? guild.roles.everyone : guild.roles.cache.get(r.id)
        ?? guild.roles.cache.find(x => x.name === r.name && x.managed === r.managed && !taken.has(x.id));
      if (r.everyone) {
        await attempt('@everyone', () => role.setPermissions(BigInt(r.permissions)));
      } else if (!r.managed) {
        const options = {
          name: r.name, hoist: r.hoist, mentionable: r.mentionable, permissions: BigInt(r.permissions),
          ...(r.colors?.secondaryColor != null ? { colors: r.colors } : { color: r.color }),
        };
        if (!role) {
          role = await attempt(`role ${r.name}`, () => guild.roles.create(options)
            .catch(() => guild.roles.create({ ...options, colors: undefined, color: r.color })));
        } else if (role.editable) {
          await attempt(`role ${r.name}`, () => role.edit(options)
            .catch(() => role.edit({ ...options, colors: undefined, color: r.color })));
        } else failed++;
        if (role && canIcon && r.icon) await attempt(`icon ${r.name}`, () => role.setIcon(buffer(r.icon)));
        else if (role && canIcon && r.unicodeEmoji) await attempt(`emoji ${r.name}`, () => role.setUnicodeEmoji(r.unicodeEmoji));
      }
      if (role) { roleIds.set(r.id, role.id); taken.add(role.id); }
    }
    if (deleteNew) {
      for (const role of [...guild.roles.cache.values()]) {
        if (!taken.has(role.id) && !role.managed && role.id !== guild.id && role.editable)
          await attempt(`delete role ${role.name}`, () => role.delete('restore'));
      }
    }
    // Only roles below the bot can be moved.
    const order = data.roles.filter(r => !r.everyone).map(r => guild.roles.cache.get(roleIds.get(r.id)))
      .filter(r => r && r.position < me.roles.highest.position);
    if (order.length) await attempt('role order', () => guild.roles.setPositions(order.map((role, n) => ({ role: role.id, position: n + 1 }))));

    await progress('⏳ أرجع الكاتكري والرومات...');
    await guild.channels.fetch();
    const used = new Set();
    const categoriesFirst = [...data.channels].sort((a, b) => (b.type === ChannelType.GuildCategory) - (a.type === ChannelType.GuildCategory));
    for (const c of categoriesFirst) {
      const parent = c.parentId ? channelIds.get(c.parentId) ?? null : null;
      let channel = guild.channels.cache.get(c.id)
        ?? guild.channels.cache.find(x => x.name === c.name && x.type === c.type && !used.has(x.id) && x.parentId === parent);
      const permissionOverwrites = c.overwrites.map(o => ({
        id: o.type === 0 ? roleIds.get(o.id) : o.id, type: o.type, allow: BigInt(o.allow), deny: BigInt(o.deny),
      })).filter(o => o.id);
      const options = { name: c.name, permissionOverwrites };
      if (c.type !== ChannelType.GuildCategory) {
        options.parent = parent;
        options.nsfw = c.nsfw;
        if (c.topic != null) options.topic = c.topic;
        if (c.type !== ChannelType.GuildAnnouncement) options.rateLimitPerUser = c.slowmode;
        if (c.archive) options.defaultAutoArchiveDuration = c.archive;
      }
      if (c.type === ChannelType.GuildVoice || c.type === ChannelType.GuildStageVoice) {
        Object.assign(options, {
          bitrate: Math.min(c.bitrate, guild.maximumBitrate), userLimit: c.userLimit,
          rtcRegion: c.rtcRegion, videoQualityMode: c.videoQualityMode ?? undefined,
        });
      }
      if (HAS_THREADS.includes(c.type)) {
        Object.assign(options, {
          availableTags: c.tags ?? [], defaultReactionEmoji: c.reaction,
          defaultSortOrder: c.sortOrder, defaultThreadRateLimitPerUser: c.threadSlowmode ?? 0,
          ...(c.type === ChannelType.GuildForum ? { defaultForumLayout: c.layout ?? 0 } : {}),
        });
      }
      if (channel) {
        await attempt(`channel ${c.name}`, () => channel.edit({ ...options, lockPermissions: false }));
      } else {
        // Announcement, stage and forum channels need Community; fall back to a normal one.
        const fallback = { [ChannelType.GuildAnnouncement]: ChannelType.GuildText, [ChannelType.GuildStageVoice]: ChannelType.GuildVoice }[c.type];
        channel = await attempt(`channel ${c.name}`, () => guild.channels.create({ ...options, type: c.type })
          .catch(err => {
            if (fallback === undefined) throw err;
            return guild.channels.create({ ...options, type: fallback });
          }));
      }
      if (channel) { channelIds.set(c.id, channel.id); used.add(channel.id); }
    }
    if (deleteNew) {
      for (const channel of [...(await guild.channels.fetch()).values()]) {
        if (channel && !channel.isThread() && !used.has(channel.id) && channel.id !== keep)
          await attempt(`delete #${channel.name}`, () => channel.delete('restore'));
      }
    }
    const positions = data.channels.filter(c => channelIds.has(c.id))
      .map(c => ({ channel: channelIds.get(c.id), position: c.position }));
    if (positions.length) await attempt('channel order', () => guild.channels.setPositions(positions));
    if (g.afkChannelId && channelIds.has(g.afkChannelId))
      await attempt('afk', () => guild.edit({ afkChannel: channelIds.get(g.afkChannelId), afkTimeout: g.afkTimeout }));
    if (g.systemChannelId && channelIds.has(g.systemChannelId))
      await attempt('system channel', () => guild.edit({ systemChannel: channelIds.get(g.systemChannelId) }));

    // Mentions inside old messages point to the new channels and roles.
    const remap = text => text?.replace(/<(#|@&)(\d+)>/g, (all, kind, id) => {
      const now = (kind === '#' ? channelIds : roleIds).get(id);
      return now ? `<${kind}${now}>` : all;
    });
    let sent = 0;
    for (const [oldId, list] of Object.entries(withMessages ? data.messages : {})) {
      const channel = guild.channels.cache.get(channelIds.get(oldId))
        ?? await guild.channels.fetch(channelIds.get(oldId) ?? oldId).catch(() => null);
      if (!channel) continue;
      await progress(`⏳ أرجع رسائل #${channel.name} — انرجعت ${sent}`);
      await attempt(`messages #${channel.name}`, async () => {
        const there = new Set();
        for await (const m of history(channel)) there.add(m.id);
        const missing = list.filter(m => !there.has(m.id));
        if (!missing.length) return;
        const hooks = await channel.fetchWebhooks();
        const hook = hooks.find(h => h.owner?.id === client.user.id && h.token)
          ?? await channel.createWebhook({ name: 'MARK-1' });
        for (const m of missing) {
          const payload = {
            content: remap(m.content) || undefined,
            username: m.username.replace(/discord|clyde/gi, '***').slice(0, 80),
            avatarURL: m.avatar, embeds: m.embeds, components: m.components,
            files: m.files.map(f => ({ name: f.name, attachment: buffer(f.data) })),
            allowedMentions: { parse: [] }, // no pings while restoring
          };
          // Buttons that belonged to another bot are rejected, so retry without them.
          const message = await attempt('message', () => hook.send(payload)
            .catch(() => hook.send({ ...payload, components: [] })));
          if (!message) continue;
          sent++;
          m.id = message.id; // so the next /restore does not send it twice
          if (m.pinned) await attempt('pin', () => channel.messages.pin(message.id));
        }
      });
    }

    // Point the saved copy at the new ids, so the next /restore matches them.
    for (const r of data.roles) if (roleIds.has(r.id)) r.id = roleIds.get(r.id);
    for (const c of data.channels) {
      for (const o of c.overwrites) if (o.type === 0) o.id = roleIds.get(o.id) ?? o.id;
      c.parentId = channelIds.get(c.parentId) ?? c.parentId;
      c.id = channelIds.get(c.id) ?? c.id;
      c.topic = remap(c.topic) ?? null;
    }
    data.messages = Object.fromEntries(Object.entries(data.messages).map(([id, l]) => [channelIds.get(id) ?? id, l]));
    g.afkChannelId = channelIds.get(g.afkChannelId) ?? g.afkChannelId;
    g.systemChannelId = channelIds.get(g.systemChannelId) ?? g.systemChannelId;
    write(guild.id, data);

    return `✅ خلص الإرجاع. انرجعت ${sent} رسالة.${failed ? `\n⚠️ ${failed} شغلة ما انرجعت (التفاصيل بالـ console). تأكد رتبة البوت فوق كل الرتب وعنده Administrator.` : ''}`;
  }

  client.on(Events.InteractionCreate, async i => {
    if (!i.inCachedGuild() || !i.isChatInputCommand() || !['copyserver', 'restore'].includes(i.commandName)) return;
    const { guild } = i;
    let locked = false;
    // The reply stops working after 15 minutes (or if its channel is gone), then a DM is used.
    const finish = text => i.editReply(text).catch(() => i.user.send(`**${guild.name}**\n${text}`).catch(() => {}));
    let last = 0;
    const progress = async text => {
      if (Date.now() - last < 3000) return;
      last = Date.now();
      await i.editReply(text).catch(() => {});
    };
    try {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      if (i.user.id !== guild.ownerId && i.user.username !== BOT_OWNER)
        return await i.editReply('بس صاحب السيرفر يكدر يستخدم هذا الأمر.');
      if (!(await guild.members.fetchMe()).permissions.has(P.Administrator))
        return await i.editReply('انطي البوت صلاحية Administrator أول.');
      if (busy.has(guild.id)) return await i.editReply('أكو نسخ أو إرجاع شغال هسه، انتظر يخلص.');
      busy.add(guild.id);
      locked = true;

      if (i.commandName === 'copyserver') return await finish(await copy(guild, progress));
      if (!fs.existsSync(fileOf(guild.id))) return await i.editReply('ماكو نسخة. استخدم /copyserver أول.');
      await finish(await restore(guild, JSON.parse(fs.readFileSync(fileOf(guild.id), 'utf8')), {
        deleteNew: i.options.getBoolean('delete_new') ?? false,
        withMessages: i.options.getBoolean('messages') ?? true,
        keep: i.channelId,
      }, progress));
    } catch (err) {
      console.error(err);
      await finish('صار خطأ. تأكد من صلاحيات البوت وترتيب رتبته.');
    } finally {
      if (locked) busy.delete(guild.id);
    }
  });

  return { commands };
};
