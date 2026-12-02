module.exports = {
  name: 'restart',
  aliases: ['reboot'],
  category: 'owner',
  description: 'Restart the bot.',
  ownerOnly: true,

  async execute(sock, msg, args, extra) {
    const from = extra?.from || msg.key.remoteJid;

    const sent = await sock.sendMessage(from, { text: '🔄 Restarting...' }, { quoted: msg });

    await new Promise(r => setTimeout(r, 1500));
    await sock.sendMessage(from, { text: `✅ Restarting now`, edit: sent.key });

    setTimeout(() => process.exit(1), 1000);
  }
};
