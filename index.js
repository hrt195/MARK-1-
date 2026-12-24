const {
  Client, Events, GatewayIntentBits, SlashCommandBuilder,
  PermissionFlagsBits, MessageFlags, EmbedBuilder,
} = require('discord.js');

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const banCommand = new SlashCommandBuilder()
  .setName('ban')
  .setDescription('حظر عضو من السيرفر')
  .addUserOption(o => o.setName('user').setDescription('العضو').setRequired(true))
  .addStringOption(o => o.setName('reason').setDescription('السبب').setMaxLength(400))
  .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers);

async function register(guild) {
  try {
    await guild.commands.set([banCommand.toJSON()]);
  } catch (err) {
    console.error(`تعذر تسجيل الأوامر في ${guild.name}:`, err.message);
  }
}

client.once(Events.ClientReady, async () => {
  console.log(`شغال: ${client.user.tag}`);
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

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'ban') return;
  if (!interaction.inCachedGuild()) return;

  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { guild, member: moderator } = interaction;
    const user = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason') ?? 'بدون سبب';

    if (!interaction.memberPermissions.has(PermissionFlagsBits.BanMembers))
      return interaction.editReply('ما عندك صلاحية الحظر.');
    if (user.id === moderator.id || user.id === client.user.id || user.id === guild.ownerId)
      return interaction.editReply('ما يصير تحظر هذا العضو.');

    const target = await guild.members.fetch(user.id).catch(() => null);
    if (target) {
      if (moderator.id !== guild.ownerId &&
          moderator.roles.highest.comparePositionTo(target.roles.highest) <= 0)
        return interaction.editReply('رتبة العضو أعلى من رتبتك أو تساويها.');
      if (!target.bannable)
        return interaction.editReply('ما أگدر أحظره. ارفع رتبة البوت وانطيه صلاحية Ban Members.');
    }

    await guild.members.ban(user.id, { reason: `${interaction.user.tag}: ${reason}` });

    const embed = new EmbedBuilder()
      .setColor(0xed4245)
      .setTitle('🔨 تم الحظر')
      .setThumbnail(user.displayAvatarURL())
      .addFields(
        { name: 'العضو', value: `<@${user.id}> (${user.tag})` },
        { name: 'بواسطة', value: `<@${moderator.id}>` },
        { name: 'السبب', value: reason },
      )
      .setTimestamp();

    try {
      await sendWebhook(interaction.channel, { embeds: [embed], allowedMentions: { parse: [] } });
    } catch (err) {
      console.error('webhook:', err.message);
      return interaction.editReply('انحظر العضو، بس ما گدرت أدز الويب هوك. انطي البوت صلاحية Manage Webhooks.');
    }
    await interaction.editReply('تم الحظر ✅');
  } catch (err) {
    console.error(err);
    if (interaction.deferred) await interaction.editReply('صار خطأ وما تم الأمر.').catch(() => {});
  }
});

if (!process.env.DISCORD_TOKEN) {
  console.error('حط DISCORD_TOKEN بمتغيرات الاستضافة.');
  process.exit(1);
}
client.login(process.env.DISCORD_TOKEN);
