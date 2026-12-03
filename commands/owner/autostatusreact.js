const { loadSettings, saveSettings } = require('../../database');
const statusDebug = require('../../utils/statusDebug');

module.exports = {
    name: 'autostatusreact',
    aliases: ['statusreact', 'asr'],
    category: 'owner',
    description: 'Auto-react to WhatsApp statuses',
    usage: '.autostatusreact <on/off/get/debug>',
    ownerOnly: true,

    async execute(sock, msg, args, extra) {
        try {
            const settings = loadSettings();
            const opt = (args[0] || '').toLowerCase();

            if (opt === 'on') {
                settings.react = true;
                saveSettings(settings);
                const emojiInfo = settings.randomEmoji && settings.emojiPool.length
                    ? `🎲 Random pool: ${settings.emojiPool.join('  ')}`
                    : `Emoji: ${settings.emoji}`;
                return extra.reply(`💙 *Status React turned ON*\n${emojiInfo}`);
            }

            if (opt === 'off') {
                settings.react = false;
                saveSettings(settings);
                return extra.reply('❌ *Status React turned OFF*');
            }

            if (opt === 'get') {
                return extra.reply(`${settings.react ? '💙' : '❌'} React: *${settings.react ? 'ON' : 'OFF'}*`);
            }

            if (opt === 'debug') {
                // Reads the live counters rather than describing them, so the
                // answer is what the process actually did, not what it should do.
                const live = global._sReactQueue?.length ?? 0;
                const done = global._sReactedIds?.size ?? 0;
                return extra.reply(
                    `🔬 *STATUS REACT DEBUG*\n━━━━━━━━━━━━\n` +
                    `Toggle: *${settings.react ? 'ON' : 'OFF'}*\n` +
                    `Emoji: ${settings.randomEmoji && settings.emojiPool?.length ? `random (${settings.emojiPool.join(' ')})` : settings.emoji}\n` +
                    `Queue now: ${live}\n` +
                    `Reacted ids held: ${done}\n` +
                    `Env trace: ${statusDebug.enabled() ? 'ON' : 'OFF (set STATUS_DEBUG=trace)'}\n` +
                    `━━━━━━━━━━━━\n` +
                    `_With trace OFF, a react that never fires leaves no record. Turn it on, post a status, then read the [STATUS-DBG] lines._`
                );
            }

            return extra.reply('⚠️ Use .autostatusreact <on/off/get/debug>');
        } catch (error) {
            await extra.reply(`❌ Error: ${error.message}`);
        }
    }
};
