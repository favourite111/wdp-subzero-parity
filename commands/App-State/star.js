/**
 * star / unstar — app-state `regular.star`, keyed per message.
 *
 *   { star: { messages: [{ id, fromMe, participant? }], star: boolean } }
 *
 * Unlike archive/pin this targets a specific message, so it works as a reply.
 * The `messages` entries are message keys, not full stored messages, and the
 * shape is `{ id, fromMe }` — the message id and its direction.
 *
 * `participant` is forwarded when known. Some forks (see the app-state index
 * fixes in Baileys) build the app-state index segment from it, and for an
 * incoming group message a missing participant makes the phone silently drop the
 * mutation — the star appears to succeed and never shows up.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');
const { getQuotedKey } = require('../../utils/viewOnce/quotedMessageKey');

const NO_QUOTE =
    '❌ *Reply to the message you want to %s.*\n\n' +
    '*Usage:* `.star` / `.unstar` as a reply\n' +
    '*Batch:* `.star 3` stars the last 3 messages in this chat\n\n' +
    '_Starred messages are visible only to you, in your own app state._';

function parseCount(args) {
    const raw = Array.isArray(args) ? args[0] : args;
    if (raw === undefined || raw === null || raw === '') return 1;
    const n = Number(String(raw).trim());
    if (!Number.isFinite(n) || n < 1) return 1;
    return Math.min(Math.floor(n), 50);
}

/** Newest N message keys from the in-memory store, newest first. */
function recentKeys(sock, jid, count) {
    const chat = sock?.botStore?.messages?.get?.(jid);
    if (!chat || !chat.size) return [];

    const out = [];
    const entries = [...chat.values()];
    for (let i = entries.length - 1; i >= 0 && out.length < count; i -= 1) {
        const key = entries[i]?.key;
        if (!key?.id) continue;
        out.push({
            id: key.id,
            fromMe: Boolean(key.fromMe),
            ...(key.participant ? { participant: key.participant } : {}),
        });
    }
    return out;
}

/** Turn a resolved quoted key into a star mutation entry. */
function toStarEntry(key) {
    if (!key?.id) return null;
    return {
        id: key.id,
        fromMe: Boolean(key.fromMe),
        ...(key.participant ? { participant: key.participant } : {}),
    };
}

function makeStarCommand(shouldStar) {
    const name = shouldStar ? 'star' : 'unstar';
    const verb = shouldStar ? 'starred' : 'unstarred';

    return {
        name,
        aliases: shouldStar ? ['favourite', 'favorite'] : ['unfavourite', 'unfavorite'],
        description: shouldStar
            ? 'Star a replied-to message, or the last N messages (app state)'
            : 'Unstar a replied-to message, or the last N messages (app state)',
        usage: `.${name} (as a reply)  |  .${name} <count>`,
        ownerOnly: false,
        groupOnly: false,

        async execute(sock, msg, args, extra = {}) {
            const chatId = extra.from || msg.key?.remoteJid;
            const reply = extra.reply;

            if (!chatId) return reply('❌ Could not resolve this chat.');

            try {
                let messages = [];

                // 1) A reply wins: star exactly the quoted message.
                const quoted = await getQuotedKey(sock, msg, chatId);
                const quotedEntry = toStarEntry(quoted);
                if (quotedEntry) {
                    messages = [quotedEntry];
                } else {
                    // 2) No reply, no explicit count, nothing to do safely.
                    const wantsBatch = String(args?.[0] ?? '').trim() !== '';
                    if (!wantsBatch) {
                        return reply(NO_QUOTE.replace('%s', shouldStar ? 'star' : 'unstar'));
                    }
                    messages = recentKeys(sock, chatId, parseCount(args));
                }

                if (!messages.length) {
                    return reply(
                        '❌ No messages are in memory for this chat, so there is nothing to ' +
                            `${shouldStar ? 'star' : 'unstar'}.\n\n_Reply to a specific message instead._`,
                    );
                }

                const result = await applyChatPatch(sock, chatId, {
                    star: { messages, star: shouldStar },
                });
                if (!result.ok) return reply(explain(result.reason));

                const count = messages.length;
                return reply(
                    shouldStar
                        ? `⭐ *${count} message${count === 1 ? '' : 's'} ${verb}.*\n\n_Visible only to you._`
                        : `☆ *${count} message${count === 1 ? '' : 's'} ${verb}.*`,
                );
            } catch (err) {
                return reply(
                    `❌ Failed to ${shouldStar ? 'star' : 'unstar'}.\n\n_${err?.message || 'unknown error'}_`,
                );
            }
        },
    };
}

module.exports = [makeStarCommand(true), makeStarCommand(false)];
