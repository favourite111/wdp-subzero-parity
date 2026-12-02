/**
 * favchat / unfavchat / favchats — favourite CHATS (app state, not messages).
 *
 * ── This is not what `.star` does ───────────────────────────────────────────
 *
 *   .star      (App-State/star.js)   favourites a MESSAGE  -> `starAction`
 *                                     index ['star', jid, msgId, ...]
 *                                     collection regular_low
 *
 *   .favchat   (this file)           favourites a CHAT     -> `favoritesAction`
 *                                     index ['favorites']
 *                                     collection regular_high, version 7
 *
 * That is why `.star` already owns the `favourite` / `favorite` aliases and this
 * file cannot use them.
 *
 * ── Why the whole list goes every time ──────────────────────────────────────
 *
 * `starAction` is a per-message flag, so one mutation touches one row. Favourites
 * are the opposite: `FavoritesAction` holds a `repeated Favorite` and the index
 * is the single key `['favorites']`. WhatsApp replaces the list wholesale on
 * every SET. Sending one id therefore deletes every other favourite.
 *
 * There is no `chatModify` case for this (ChatModification has no favourites
 * member), but the socket exposes `appPatch` directly and it takes a raw
 * `WAPatchCreate` — so no SDK change is needed. `proto.SyncActionValue.
 * FavoritesAction` has been in stock junexbaileys since before 1.4.7.
 *
 * ── Where the list comes from ───────────────────────────────────────────────
 *
 * A linked device cannot read the current favourites, and this build does not
 * track app-state mutations. So the local list is seeded from the phone:
 *
 *     .favchats seed 2348012345678 120363xxx@g.us ...
 *
 * and then kept locally as you add and remove. If the phone's list changes
 * behind the bot's back, `.favchat` will overwrite that change — the seed is
 * the source of truth for the bot.
 *
 * ── Ids are @lid ────────────────────────────────────────────────────────────
 *
 * Observed on a real account: favourites are stored with `@lid` identifiers, not
 * phone-number JIDs. Pass them in the form the list stores; a plain number is
 * left alone rather than guessed at.
 */

// Where the bot keeps its local copy of the favourite list.
const STORE_KEY = 'favoriteChats';

function getStore(sock) {
    const db = sock?.botStore?.db || sock?.db || null;
    if (!db) return null;
    return db;
}

function readList(sock) {
    const db = getStore(sock);
    if (!db) return null;
    try {
        if (typeof db.get === 'function') {
            const v = db.get(STORE_KEY, 'list');
            if (Array.isArray(v)) return v;
            if (typeof v === 'string') return JSON.parse(v);
            return [];
        }
    } catch (_) {
        return null;
    }
    return null;
}

function writeList(sock, list) {
    const db = getStore(sock);
    if (!db) return false;
    try {
        if (typeof db.set === 'function') {
            db.set(STORE_KEY, 'list', list);
            return true;
        }
    } catch (_) {}
    return false;
}

/** `2348012345678` -> `2348012345678@lid`; anything already carrying @ is kept. */
function normalizeFavId(input) {
    const raw = String(input || '').trim();
    if (!raw) return null;
    if (raw.includes('@')) return raw;
    if (/^\d{6,20}$/.test(raw)) return `${raw}@lid`;
    return null;
}

/** Strip the server so replies stay short. */
function shortId(jid) {
    return String(jid || '').replace(/@(lid|s\.whatsapp\.net|g\.us)$/, '');
}

function hasFavoritesAction(proto) {
    return typeof proto?.SyncActionValue?.FavoritesAction === 'function';
}

/**
 * One SET of the whole collection. This is the only mutation shape WhatsApp
 * uses for favourites — there is no per-item add/remove.
 */
function favouritePatch(jids) {
    return {
        syncAction: {
            favoritesAction: {
                favorites: jids.map((id) => ({ id })),
            },
        },
        index: ['favorites'],
        type: 'regular_high',
        apiVersion: 7,
        operation: 0, // proto.SyncdMutation.SyncdOperation.SET
    };
}

function usageText() {
    return (
        '⭐ *Favourite chats*\n\n' +
        '*Usage:*\n' +
        '• `.favchat` — favourite this chat\n' +
        '• `.unfavchat` — remove this chat\n' +
        '• `.favchats` — list what the bot has\n' +
        '• `.favchats seed <id> <id> …` — load the list from your phone\n\n' +
        '_This is a CHAT favourite, not a message star — see `.star` for that._\n' +
        '_Favourites show up under the ⭐ filter in your chat list, on your account only._'
    );
}

/** Shared sender. */
async function sendFavouriteList(sock, nextList, reply) {
    try {
        const { proto } = require('@whiskeysockets/baileys');
        if (!hasFavoritesAction(proto)) {
            return reply(
                '⚠️ *This build has no `FavoritesAction`.*\n\n' +
                    '`proto.SyncActionValue.FavoritesAction` is missing, so favourites\n' +
                    'cannot be written. Stock junexbaileys 1.4.7 has it.',
            );
        }
        if (typeof sock.appPatch !== 'function') {
            return reply(
                '⚠️ *This socket cannot send raw app-state patches.*\n\n' +
                    '`.favchat` needs `sock.appPatch`, which the SDK exposes but\n' +
                    '`chatModify` does not route favourites through.',
            );
        }

        await sock.appPatch(favouritePatch(nextList));
        return true;
    } catch (err) {
        const reason = err?.message || 'unknown error';
        return reply(`❌ Failed to write favourites.\n\n_${reason}_`);
    }
}

const favChat = {
    name: 'favchat',
    aliases: ['chatfav', 'fav'],
    description: 'Favourite this chat (app state, regular_high)',
    usage: '.favchat',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');
        if (chatId === 'status@broadcast') return reply('❌ Status cannot be favourited.');

        const current = readList(sock);
        if (current === null) {
            return reply(
                '⚠️ *No store to remember favourites in.*\n\n' +
                    'The bot needs `sock.botStore.db` to hold the list between calls.\n' +
                    'Without it every write would wipe the others.',
            );
        }

        if (current.includes(chatId)) {
            return reply(`⭐ *Already a favourite.*\n\n_${shortId(chatId)}_`);
        }

        const next = [...current, chatId];
        const sent = await sendFavouriteList(sock, next, reply);
        if (sent !== true) return sent;

        if (!writeList(sock, next)) {
            return reply('⚠️ Sent, but could not save the list locally — it will drift.');
        }

        return reply(
            `⭐ *Added to favourites.*\n\n` +
                `_${shortId(chatId)}_\n\n` +
                `_${next.length} favourite${next.length === 1 ? '' : 's'} total._\n` +
                '_Check the ⭐ filter in your chat list on your phone._',
        );
    },
};

const unfavChat = {
    name: 'unfavchat',
    aliases: ['chatunfav', 'unfav'],
    description: 'Remove this chat from favourites (app state)',
    usage: '.unfavchat',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');

        const current = readList(sock);
        if (current === null) return reply('⚠️ *No store to read favourites from.*');

        if (!current.includes(chatId)) {
            return reply(`❌ *Not a favourite.*\n\n_${shortId(chatId)}_`);
        }

        const next = current.filter((id) => id !== chatId);
        const sent = await sendFavouriteList(sock, next, reply);
        if (sent !== true) return sent;

        writeList(sock, next);
        return reply(
            `☆ *Removed from favourites.*\n\n` +
                `_${shortId(chatId)}_\n\n` +
                `_${next.length} left._`,
        );
    },
};

const favChats = {
    name: 'favchats',
    aliases: ['chatfavs', 'favlist'],
    description: 'List or seed the favourite-chat list the bot keeps',
    usage: '.favchats  |  .favchats seed <id> <id> …',
    ownerOnly: true,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const reply = extra.reply;
        const list = Array.isArray(args) ? args : [args];
        const sub = String(list[0] || '').trim().toLowerCase();

        const current = readList(sock);
        if (current === null) {
            return reply(
                '⚠️ *No store available.*\n\nThe bot needs `sock.botStore.db` to hold favourites.',
            );
        }

        if (sub === 'seed') {
            const ids = list
                .slice(1)
                .map(normalizeFavId)
                .filter(Boolean);
            if (!ids.length) {
                return reply(
                    '❌ *Nothing to seed.*\n\n' +
                        '`.favchats seed 2348012345678 120363xxx@g.us`\n\n' +
                        '_Ids are stored as given; a bare number becomes `@lid`._',
                );
            }
            if (!writeList(sock, ids)) return reply('❌ Could not save the list.');

            const unique = [...new Set(ids)];
            return reply(
                `🌱 *Seeded ${unique.length} favourite${unique.length === 1 ? '' : 's'}.*\n\n` +
                    unique.slice(0, 15).map((id) => `• ${shortId(id)}`).join('\n') +
                    (unique.length > 15 ? `\n_…and ${unique.length - 15} more._` : '') +
                    '\n\n_This is the bot\'s local copy. Changing favourites on your phone_\n' +
                    '_does not update it — re-seed to resync._',
            );
        }

        if (!current.length) {
            return reply(usageText());
        }

        return reply(
            `⭐ *Favourite chats (${current.length})*\n\n` +
                current.map((id) => `• ${shortId(id)}`).join('\n') +
                '\n\n_This is the bot\'s copy. Re-seed to resync with your phone._',
        );
    },
};

module.exports = [favChat, unfavChat, favChats];
module.exports.favouritePatch = favouritePatch;
module.exports.normalizeFavId = normalizeFavId;
module.exports.STORE_KEY = STORE_KEY;
