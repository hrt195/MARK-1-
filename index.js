const {
  Client, Events, GatewayIntentBits, SlashCommandBuilder,
  PermissionFlagsBits, MessageFlags, EmbedBuilder,
} = require('discord.js');

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const banCommand = new SlashCommandBuilder()
  .setName('ban')
  .setDescription('Ban a member from the server')
  .addUserOption(o => o.setName('user').setDescription('Member to ban').setRequired(true))
  .addStringOption(o => o.setName('reason').setDescription('Reason').setMaxLength(400))
  .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers);

async function register(guild) {
  try {
    await guild.commands.set([banCommand.toJSON()]);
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

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'ban') return;
  if (!interaction.inCachedGuild()) return;

  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { guild, member: moderator } = interaction;
    const user = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason') ?? 'No reason provided';

    if (!interaction.memberPermissions.has(PermissionFlagsBits.BanMembers))
      return interaction.editReply("You don't have permission to ban members.");
    if (user.id === moderator.id || user.id === client.user.id || user.id === guild.ownerId)
      return interaction.editReply('You cannot ban this member.');

    const target = await guild.members.fetch(user.id).catch(() => null);
    if (target) {
      if (moderator.id !== guild.ownerId &&
          moderator.roles.highest.comparePositionTo(target.roles.highest) <= 0)
        return interaction.editReply("This member's role is higher than or equal to yours.");
      if (!target.bannable)
        return interaction.editReply("I can't ban this member. Move my role higher and give me the Ban Members permission.");
    }

    await guild.members.ban(user.id, { reason: `${interaction.user.tag}: ${reason}` });

    const embed = new EmbedBuilder()
      .setColor(0xed4245)
      .setTitle('🔨 Member Banned')
      .setThumbnail(user.displayAvatarURL())
      .addFields(
        { name: 'Member', value: `<@${user.id}> (${user.tag})` },
        { name: 'Banned by', value: `<@${moderator.id}>` },
        { name: 'Reason', value: reason },
      )
      .setTimestamp();

    try {
      await sendWebhook(interaction.channel, { embeds: [embed], allowedMentions: { parse: [] } });
    } catch (err) {
      console.error('webhook:', err.message);
      return interaction.editReply('The member was banned, but I could not send the webhook. Give me the Manage Webhooks permission.');
    }
    await interaction.editReply('Banned ✅');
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
