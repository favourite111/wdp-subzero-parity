/**
 * clearchat — Clear/delete the current chat.
 *
 * Ported from SubZero (favourite111/Sub-, command/clearchat.js) so the behaviour is
 * the same: clear the chat in your own app state, keeping the history on
 * WhatsApp's servers for the other participants.
 *
 * Permission model is SubZero's, deliberately NOT `ownerOnly`:
 *   group  -> group admin OR bot owner/sudo
 *   DM     -> bot owner (or a fromMe message)
 * `.wdp`'s dispatcher would reject a plain admin on an `ownerOnly` command, so the
 * check lives here instead.
 */

module.exports = {
    name: 'clearchat',
    aliases: ['deletechat'],
    category: 'owner',
    description: 'Clear/delete the current chat',
    usage: '.clearchat',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const isGroup = String(chatId || '').endsWith('@g.us');
        const senderId = extra.sender || msg.key?.participant || msg.key?.remoteJid;
        const isOwnerOrSudo = Boolean(extra.isOwner || extra.isSudo);
        const reply = (text) => socket_reply(sock, chatId, msg, extra, text);

        if (!chatId) {
            return reply('❌ Could not resolve this chat.');
        }

        // Group: admins or the bot owner may clear it.
        if (isGroup && !isOwnerOrSudo) {
            if (!extra.isAdmin) {
                return reply('❌ Only group admins or bot owner can clear this chat.');
            }
        }

        // DM: only the bot owner may clear it.
        if (!isGroup && !isOwnerOrSudo && !msg.key?.fromMe) {
            return reply('❌ Only the bot owner can clear DM chats.');
        }

        if (typeof sock.chatModify !== 'function') {
            return reply('❌ This Baileys runtime does not support clearing chats.');
        }

        // The fork validates the key and the timestamp before building the patch:
        //   * key.remoteJid is required ("Incomplete key")
        //   * messageTimestamp must be present and numeric ("Missing timestamp")
        // SubZero passes msg.key verbatim, which can miss remoteJid. Fill it in.
        const key = {
            ...msg.key,
            remoteJid: msg.key?.remoteJid || chatId,
        };

        const timestamp = normaliseTimestamp(msg.messageTimestamp);
        if (timestamp === null) {
            return reply('❌ This runtime did not expose a timestamp for the message, so the chat cannot be cleared.');
        }

        try {
            await sock.chatModify({
                delete: true,
                lastMessages: [{
                    key,
                    messageTimestamp: timestamp,
                }],
            }, chatId);

            return reply('🗑️ *Chat cleared successfully!*');
        } catch (err) {
            console.error('[CLEARCHAT] Error:', err?.message || err);
            return reply(`❌ Failed to clear chat: ${err?.message || 'unknown error'}`);
        }
    },
};

/**
 * messageTimestamp arrives as a Long in some Baileys builds, a number in others.
 * Return seconds as a plain number, or null when it is unusable.
 */
function normaliseTimestamp(value) {
    let number;
    if (value && typeof value.toNumber === 'function') number = value.toNumber();
    else number = Number(value);

    if (!Number.isFinite(number) || number <= 0) return null;

    // Tolerate millisecond timestamps.
    return Math.floor(number > 1e12 ? number / 1000 : number);
}

function socket_reply(sock, chatId, msg, extra, text) {
    if (typeof extra.reply === 'function') return extra.reply(text);
    return sock.sendMessage(chatId, { text }, { quoted: msg });
}
