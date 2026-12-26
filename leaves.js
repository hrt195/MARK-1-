const {
  Events, SlashCommandBuilder, PermissionFlagsBits, MessageFlags, EmbedBuilder, ChannelType,
} = require('discord.js');
const path = require('path');

const FILE = path.join(__dirname, 'leaves.json');

module.exports = function leaves({ client, loadJson, saveJson, sendWebhook }) {
  const data = loadJson(FILE); // { guildId: channelId }

  const commands = [
    new SlashCommandBuilder()
      .setName('leavs')
      .setDescription('Choose the channel for leave messages')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .addChannelOption(o => o.setName('channel').setDescription('Leave channel').setRequired(true)
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
  ];

  client.on(Events.InteractionCreate, async interaction => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'leavs') return;
    if (!interaction.inCachedGuild()) return;

    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild))
        return await interaction.editReply("You don't have permission to use this command.");

      const channel = interaction.options.getChannel('channel', true);
      const me = interaction.guild.members.me;
      if (!channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageWebhooks]))
        return await interaction.editReply('Give me View Channel and Manage Webhooks in that channel first.');

      data[interaction.guild.id] = channel.id;
      saveJson(FILE, data);
      const note = client.options.intents?.has('GuildMembers')
        ? ''
        : ' But first turn on Server Members Intent in the Developer Portal and restart me.';
      await interaction.editReply(`Leave messages will be sent to <#${channel.id}> ✅${note}`);
    } catch (err) {
      console.error('leavs:', err.message);
      if (interaction.deferred) await interaction.editReply('Something went wrong.').catch(() => {});
    }
  });

  client.on(Events.GuildMemberRemove, async member => {
    const channelId = data[member.guild.id];
    if (!channelId || member.id === client.user.id) return;
    try {
      const channel = await member.guild.channels.fetch(channelId);
      const embed = new EmbedBuilder()
        .setColor(0xed4245)
        .setDescription(`<@${member.id}> leave the server`)
        .setThumbnail(member.user.displayAvatarURL({ size: 256 })); // top right corner
      await sendWebhook(channel, {
        content: `<@${member.id}>`,
        embeds: [embed],
        allowedMentions: { users: [member.id] },
      }, member.guild);
    } catch (err) {
      console.error('leave message:', err.message);
    }
  });

  return { commands };
};
