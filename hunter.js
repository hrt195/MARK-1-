// Hunter bot commands inside MARK-1. The Hunter blacklist is left out: MARK-1 has its own.
const fs = require('fs');
const path = require('path');
const { Events, PermissionFlagsBits, MessageFlags } = require('discord.js');
const raid = require('./hunter/raid');
const warn = require('./hunter/warn');
const raidline = require('./hunter/raidline');
const panels = require('./hunter/panels');
const roleinfo = require('./hunter/roleinfo');
const tagpanel = require('./hunter/tagpanel');
const voice = require('./hunter/voice');
const assistant = require('./hunter/assistant');

const DATA_DIR = path.join(__dirname, 'hunter', 'data');
const FILE = path.join(DATA_DIR, 'hunter.json');
const BLACKLIST_FILE = path.join(__dirname, 'blacklist.json'); // MARK-1's blacklist (read only)

module.exports = function hunter({ client, loadJson, saveJson }) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = loadJson(FILE);
  const save = () => saveJson(FILE, db);
  const g = id => (db[id] ??= {});

  const commands = [
    raid.command, warn.command, ...raidline.commands, ...panels.commands,
    ...roleinfo.commands, ...tagpanel.commands, ...voice.commands,
  ];
  const names = new Set(commands.map(c => c.name));

  raidline.register(client, g, save);
  assistant.register(client); // Jarvis text chat
  voice.register(client); // welcome message set up by voice

  async function run(i) {
    const data = () => g(i.guild.id);
    if (roleinfo.isMine(i)) return roleinfo.handle(i, data(), save);
    if (i.isButton()) {
      if (!i.customId.startsWith('panel:')) return;
      // Blacklisted members cannot take roles.
      const users = loadJson(BLACKLIST_FILE)[i.guild.id]?.users ?? {};
      return panels.button(i, { ...data(), users });
    }
    if (!i.isChatInputCommand() || !names.has(i.commandName)) return;
    if (tagpanel.isMine(i)) return tagpanel.handle(i, data(), save);
    if (voice.isMine(i)) return voice.handle(i);
    if (panels.commands.some(c => c.name === i.commandName)) return panels.handle(i, data(), save);
    if (i.commandName === raid.command.name) return raid.handle(i); // open to everyone
    if (i.commandName === warn.command.name) return warn.handle(i, data(), save);
    // raidline and raidlinesetup
    if (!i.memberPermissions.has(PermissionFlagsBits.ManageRoles))
      return i.reply({ content: "❌ You don't have permission to use this.", flags: MessageFlags.Ephemeral });
    return raidline.handle(i, data(), save);
  }

  client.on(Events.InteractionCreate, async i => {
    if (!i.inCachedGuild()) return;
    try {
      await run(i);
    } catch (e) {
      console.error('hunter:', e);
      const msg = { content: '❌ Something went wrong.', flags: MessageFlags.Ephemeral };
      if (i.deferred || i.replied) await i.followUp(msg).catch(() => {});
      else await i.reply(msg).catch(() => {});
    }
  });

  return { commands };
};
