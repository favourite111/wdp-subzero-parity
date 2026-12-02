/**
 * deleteforme / delme — app-state `regular.deleteMessageForMe`.
 *
 *   { deleteForMe: { deleteMedia: boolean, key: WAMessageKey, timestamp: number } }
 *
 * Note what this does NOT take: `lastMessages`. deleteForMe carries its own key
 * and timestamp, so adding a lastMessages array would be an inconsistent patch.
 * chatPatch strips one if a caller ever adds it.
 *
 * This supersedes `commands/owner/deleteforme.js` (`.deleteforme` / `.delme`),
 * which sent the same mutation but live-checked `sock.deleteMessageForMe` first —
 * a method almost no fork has, so it fell through to the same chatModify branch.
 * The guard is gone here, and a stale store entry can no longer send an
 * unusable key.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');
const { getQuotedKey } = require('../../utils/viewOnce/quotedMessageKey');

function timestampSeconds(value) {
    let n;
    if (value && typeof value.toNumber === 'function') n = value.toNumber();
    else n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return Math.floor(Date.now() / 1000);
    // tolerate milliseconds coming through
    return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

const deleteForMe = {
    name: 'deleteforme',
    aliases: ['delme'],
    description: 'Delete a replied-to message for the bot account only (app state)',
    usage: '.deleteforme (as a reply)',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');

        const key = await getQuotedKey(sock, msg, chatId);
        if (!key?.id) {
            return reply(
                '❌ *Reply to the message you want to delete.*\n\n' +
                    '*Usage:* `.deleteforme` as a reply\n\n' +
                    '_This removes the message from YOUR view only. Everyone else keeps it._',
            );
        }

        // The store keeps the timestamp; fall back to now when it is missing.
        const stored = sock?.botStore?.messages?.get?.(chatId)?.get?.(key.id);
        const timestamp = timestampSeconds(stored?.messageTimestamp);

        try {
            const result = await applyChatPatch(sock, chatId, {
                deleteForMe: { deleteMedia: true, key, timestamp },
            });
            if (!result.ok) return reply(explain(result.reason));

            // A reaction is a fire-and-forget flourish; never let it fail the command.
            try {
                if (typeof extra.react === 'function') await extra.react('🗑️');
            } catch (_) { /* ignore */ }

            return reply(
                '🗑️ *Message deleted for the bot account only.*\n\n' +
                    '_Other participants still see it._',
            );
        } catch (err) {
            return reply(
                `❌ Could not delete that message for the bot account.\n\n_${err?.message || 'unknown error'}_`,
            );
        }
    },
};

module.exports = deleteForMe;
