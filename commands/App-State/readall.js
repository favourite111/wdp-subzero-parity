/**
 * readall — mark every stored message in this chat as read.
 *
 * This is NOT a chatModify operation. `readMessages` is the socket's receipt
 * API: it sends read receipts for explicit message keys. There is no "mark the
 * whole chat read" call in Baileys, so the keys have to be enumerated — which is
 * why this file pulls them from the in-memory store.
 *
 * Because it works from the store, it can only mark what the bot has actually
 * seen. On a fresh start that is little or nothing, and the reply says so rather
 * than silently doing nothing.
 */

const MAX_KEYS = 100;

function storedKeys(sock, jid) {
    const chat = sock?.botStore?.messages?.get?.(jid);
    if (!chat || !chat.size) return [];

    const out = [];
    const entries = [...chat.values()];
    for (let i = entries.length - 1; i >= 0 && out.length < MAX_KEYS; i -= 1) {
        const key = entries[i]?.key;
        if (!key?.id || !key?.remoteJid) continue;
        out.push({
            remoteJid: key.remoteJid,
            id: key.id,
            fromMe: Boolean(key.fromMe),
            ...(key.participant ? { participant: key.participant } : {}),
        });
    }
    return out;
}

module.exports = {
    name: 'readall',
    aliases: ['markallread', 'readchatall'],
    description: 'Send read receipts for every message the bot remembers in this chat',
    usage: '.readall',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');

        if (typeof sock.readMessages !== 'function') {
            return reply('❌ This Baileys runtime does not support sending read receipts.');
        }

        const keys = storedKeys(sock, chatId);
        if (!keys.length) {
            return reply(
                '❌ No messages are in memory for this chat, so there is nothing to mark.\n\n' +
                    '_The bot only remembers messages it has seen since it started._',
            );
        }

        try {
            await sock.readMessages(keys);
            const capped = keys.length >= MAX_KEYS ? ` (capped at ${MAX_KEYS})` : '';
            return reply(
                `✅ *Read receipts sent for ${keys.length} message${keys.length === 1 ? '' : 's'}${capped}.*\n\n` +
                    '_These go to the senders — unlike `.markread`, which only changes your own state._',
            );
        } catch (err) {
            return reply(`❌ Failed to send read receipts.\n\n_${err?.message || 'unknown error'}_`);
        }
    },
};
