/**
 * chatmute / chatunmute — app-state `regular.mute`, for the CHAT itself.
 *
 * Deliberately NOT called `.mute` / `.unmute`: those already exist in
 * `commands/admin/mute.js` and mean something completely different —
 *
 *   .mute   (admin/)     silences a group member, or locks the whole group
 *   .chatmute (this file) silences the chat in your own chat list (app state)
 *
 * Reusing the names would have silently replaced a working admin command.
 *
 * WHAT THE PAYLOAD ACTUALLY IS
 *
 * Baileys does not convert anything here. From src/Utils/chat-utils.ts:
 *
 *     if ('mute' in mod) {
 *         syncAction: { muteAction: {
 *             muted: !!mod.mute,
 *             muteEndTimestamp: mod.mute || undefined
 *         }}
 *     }
 *
 * `mod.mute` is used DIRECTLY as `muteEndTimestamp`, which WhatsApp reads as an
 * ABSOLUTE epoch-milliseconds timestamp. It is not a duration.
 *
 * The public docs say "mute durations are expressed in milliseconds" and show
 * `{ mute: 8 * 60 * 60 * 1000 }`. That is wrong for this implementation: it sets
 * muteEndTimestamp to 28800000, i.e. 1 January 1970 08:00 UTC, a moment long in
 * the past, so the chat unmutes the instant it is muted.
 *
 * older examples that pass `Date.now() + 8*60*60*1000` are the correct shape.
 * This file sends an absolute timestamp and nothing else.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');

const DURATIONS = {
    '8h': { ms: 8 * 60 * 60 * 1000, label: '8 hours' },
    '1d': { ms: 24 * 60 * 60 * 1000, label: '24 hours' },
    '7d': { ms: 7 * 24 * 60 * 60 * 1000, label: '7 days' },
    '30d': { ms: 30 * 24 * 60 * 60 * 1000, label: '30 days' },
    '1y': { ms: 365 * 24 * 60 * 60 * 1000, label: '1 year' },
};

const DEFAULT_KEY = '8h';

/**
 * Returns the absolute epoch-ms timestamp to mute until.
 * WhatsApp convention: -1 (or 0) means "muted forever".
 */
function resolveDuration(args) {
    const raw = String((Array.isArray(args) ? args[0] : args) || '').trim().toLowerCase();
    if (!raw) return { key: DEFAULT_KEY, ...DURATIONS[DEFAULT_KEY] };
    if (DURATIONS[raw]) return { key: raw, ...DURATIONS[raw] };

    // Also accept a bare number of hours: `.chatmute 3`
    const hours = Number(raw);
    if (Number.isFinite(hours) && hours > 0) {
        const ms = Math.min(Math.round(hours * 60 * 60 * 1000), DURATIONS['1y'].ms);
        return { key: String(hours) + 'h', ms, label: `${hours} hour${hours === 1 ? '' : 's'}` };
    }
    return null;
}

/** Convert an offset (ms from now) into the absolute timestamp WhatsApp wants. */
function muteUntil(offsetMs) {
    return Date.now() + offsetMs;
}

function usageText(prefix) {
    return (
        '*Usage:* `.chatmute [duration]`\n\n' +
        '*Durations:* ' +
        Object.keys(DURATIONS).map((k) => '`' + k + '`').join(' · ') +
        '\n*Or hours:* `.chatmute 3`\n' +
        `*Default:* ${DEFAULT_KEY}\n\n` +
        '_Chat mute only affects YOUR notifications. The other participant is never told._\n' +
        '_To mute a group member instead, use `.mute @user`._'
    );
}

const chatMute = {
    name: 'chatmute',
    aliases: ['cmute', 'mutechat'],
    description: 'Mute notifications for this chat in your own chat list (app state)',
    usage: '.chatmute [8h|1d|7d|30d|1y|<hours>]',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');

        const duration = resolveDuration(args);
        if (!duration) return reply('❌ Unknown duration.\n\n' + usageText());

        try {
            // Absolute epoch-ms, NOT the duration. See the header.
            const result = await applyChatPatch(sock, chatId, { mute: muteUntil(duration.ms) });
            if (!result.ok) return reply(explain(result.reason));

            const until = new Date(muteUntil(duration.ms));
            return reply(
                `🔕 *Chat muted for ${duration.label}.*\n\n` +
                    `_Until ${until.toISOString().replace('T', ' ').slice(0, 16)} UTC._\n` +
                    '_Notifications for this chat are off on your account only._',
            );
        } catch (err) {
            return reply(`❌ Failed to mute this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
    },
};

const chatUnmute = {
    name: 'chatunmute',
    aliases: ['cunmute', 'unmutechat'],
    description: 'Unmute notifications for this chat (app state)',
    usage: '.chatunmute',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');

        try {
            // `mute: null` is how you remove a mute.
            const result = await applyChatPatch(sock, chatId, { mute: null });
            if (!result.ok) return reply(explain(result.reason));

            return reply('🔔 *Chat unmuted.*\n\nYou will get notifications for this chat again.');
        } catch (err) {
            return reply(`❌ Failed to unmute this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
    },
};

module.exports = [chatMute, chatUnmute];
