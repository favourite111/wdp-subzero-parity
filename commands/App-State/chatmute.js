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
 * The mute value is a DURATION IN MILLISECONDS, not an absolute timestamp —
 * `mute: 8*60*60*1000` mutes for eight hours. `mute: null` unmutes. The docs and
 * older examples disagree on this (`Date.now() + ...` appears in one place), so
 * this file always sends the plain duration.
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
            // No lastMessages: mute is pure chat metadata.
            const result = await applyChatPatch(sock, chatId, { mute: duration.ms });
            if (!result.ok) return reply(explain(result.reason));

            return reply(
                `🔕 *Chat muted for ${duration.label}.*\n\n` +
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
