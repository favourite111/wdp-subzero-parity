/**
 * chattheme — a ProtocolMessage, not app state.
 *
 * Every other command in this folder goes through `applyChatPatch` because
 * app-state syncs `regular` / `regular_high` / `critical_unblock_low` blobs.
 * Chat themes do not live there. `ChatModification` has no theme member
 * (archive, pin, mute, star, markRead, delete, label, quickReply, …) and
 * `chatModify` throws on an unknown key, so the app-state path cannot reach
 * this at all.
 *
 * A theme is a *message* — specifically:
 *
 *     { protocolMessage: { type: 34, chatThemeSetting: { ... } } }
 *
 * `CHAT_THEME_SETTING = 34` on `Message.ProtocolMessage.Type`. That message id
 * does not exist in stock Baileys / junexbaileys releases; it was added to
 * JuneX-baileys (supreme-Lord2/JuneX-baileys@724c52b) together with the six
 * wallpaper messages from WhatsApp Web proto 2.3000.1056942037.
 *
 * ── Who sees it ─────────────────────────────────────────────────────────────
 *
 * WhatsApp's own confirmation sheet says it plainly:
 *
 *     "Only you see your chat themes."
 *
 * So this changes the appearance on the *sender's* account and nothing else.
 * No participant's phone is touched. There is no server-side mechanism to theme
 * anybody else, and the replies below say so rather than implying otherwise.
 *
 * ── What is verified and what is not ────────────────────────────────────────
 *
 * Verified: the payload encodes byte-for-byte identically to protobufjs' own
 * encoder for every wallpaper branch (see the SDK commit).
 *
 * NOT verified: that WhatsApp's servers accept this from a *linked device*.
 * The one library that exposes the feature reports
 * `submissionStatus: 'written'`, `serverOutcome: 'unconfirmed'`, and rejects
 * `scope: 'me'`. So the bot does not claim success — it asks the user to look.
 */

const TYPE_CHAT_THEME_SETTING = 34;

/**
 * Preset ids are the app's own, in the `<Name>@<Variant>` form WhatsApp
 * normalises to. `@Minimal` is the flat, doodle-light scheme.
 */
const PRESETS = {
    'default-blue': 'Default-Blue@Minimal',
    emerald: 'Emerald@Minimal',
    pink: 'Pink@Minimal',
    red: 'Red@Minimal',
    'royal-blue': 'Royal-Blue@Minimal',
    'tyrian-purple': 'Tyrian-Purple@Minimal',
    'whatsapp-green': 'WhatsApp-Green@Minimal',
};

/** Aliases people actually type. */
const ALIASES = {
    blue: 'default-blue',
    default: 'default-blue',
    green: 'emerald',
    purple: 'tyrian-purple',
    tyrian: 'tyrian-purple',
    royal: 'royal-blue',
    // `off` is handled separately so it can never collide with a preset name.
};

/**
 * `#1F2C34` or `1F2C34` -> opaque ARGB; `#80123456` -> used as given.
 * fixed32 on the wire, so it must be an unsigned 32-bit integer.
 */
function parseArgb(input) {
    if (typeof input === 'number' && Number.isFinite(input)) return input >>> 0;
    const raw = String(input || '').replace(/^#/, '').trim();
    if (/^[0-9a-fA-F]{6}$/.test(raw)) return (0xff000000 | parseInt(raw, 16)) >>> 0;
    if (/^[0-9a-fA-F]{8}$/.test(raw)) return parseInt(raw, 16) >>> 0;
    return null;
}

/**
 * Does the installed proto know this message type?
 *
 * Checked at call time, not import time, so a stale SDK produces a clear
 * explanation instead of a TypeError deep inside sendMessage.
 */
function themeSupport(sock, proto) {
    const p = proto || sock?.proto;
    const values = p?.Message?.ProtocolMessage?.Type;
    if (!values) return false;
    return Object.prototype.hasOwnProperty.call(values, 'CHAT_THEME_SETTING');
}

function presetList() {
    return Object.keys(PRESETS)
        .map((k) => `• \`${k}\``)
        .join('\n');
}

function usageText() {
    return (
        '🎨 *Chat theme*\n\n' +
        '*Usage:* `.chattheme <preset>`\n\n' +
        '*Presets:*\n' +
        presetList() +
        '\n\n*Other:*\n' +
        '• `.chattheme solid #1F2C34` — any colour\n' +
        '• `.chattheme off` — back to default\n' +
        '• `.chattheme list` — show this list\n\n' +
        '_WhatsApp: "Only you see your chat themes." This changes your own view_\n' +
        '_of the chat. Nobody else’s phone is affected._'
    );
}

const chatTheme = {
    name: 'chattheme',
    aliases: ['settheme', 'chatt', 'theme'],
    description: 'Change your own view of this chat (protocol message, not app state)',
    usage: '.chattheme <preset|solid #hex|off|list>',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');

        const list = Array.isArray(args) ? args : [args];
        const first = String(list[0] || '').trim().toLowerCase();

        if (!first || first === 'list' || first === 'help') return reply(usageText());

        const { proto, generateMessageID } = require('@whiskeysockets/baileys');

        if (typeof sock.relayMessage !== 'function') {
            return reply(
                '⚠️ *This socket cannot relay messages directly.*\n\n' +
                    '`.chattheme` needs `sock.relayMessage`, which a protocol message\n' +
                    'requires. The sendMessage path throws "Invalid media type" for\n' +
                    'message types the SDK does not generate content for.',
            );
        }

        if (!themeSupport(sock, proto)) {
            return reply(
                '⚠️ *This build cannot send chat themes yet.*\n\n' +
                    'The proto is missing `CHAT_THEME_SETTING`.\n' +
                    'It was added in JuneX-baileys `724c52b` — update the SDK,\n' +
                    'then reinstall and restart the bot.',
            );
        }

        // ── build the setting ────────────────────────────────────────────────
        let setting;
        let label;

        if (first === 'off' || first === 'clear' || first === 'reset' || first === 'none') {
            setting = { settingTimestampMs: Date.now(), clearTheme: true };
            label = 'the default';
        } else if (first === 'solid' || first === 'colour' || first === 'color') {
            const argb = parseArgb(list[1]);
            if (argb === null) {
                return reply(
                    '❌ *Give me a colour.*\n\n' +
                        '`.chattheme solid #1F2C34`\n' +
                        '`.chattheme solid #80123456` (with alpha)\n\n' +
                        '_6 or 8 hex digits, `#` optional._',
                );
            }
            setting = {
                settingTimestampMs: Date.now(),
                solidColor: {
                    backgroundLightArgb: argb,
                    backgroundDarkArgb: argb,
                    isDoodleEnabled: false,
                },
            };
            label = `solid \`${String(list[1])}\``;
        } else {
            const key = ALIASES[first] || first;
            if (!PRESETS[key]) {
                return reply(`❌ No theme called "${first}".\n\n` + usageText());
            }
            setting = {
                settingTimestampMs: Date.now(),
                colorSchemeId: PRESETS[key],
                // A scheme with no wallpaper branch looks half-applied; pin the
                // default wallpaper to the scheme so the pair always matches.
                defaultWallpaper: { isDoodleEnabled: true },
            };
            label = key;
        }

        const content = {
            protocolMessage: {
                type: TYPE_CHAT_THEME_SETTING,
                chatThemeSetting: setting,
            },
        };

        // Encode once before sending. This proto is generated with --no-verify,
        // so there is no verify() to lean on; encoding is the real check that
        // every field name and number above matches the generated code.
        try {
            proto.Message.encode(proto.Message.fromObject(content)).finish();
        } catch (err) {
            return reply(`❌ Internal error building the theme.\n\n_${err?.message || 'encode failed'}_`);
        }

        try {
            // sendMessage() cannot carry this. generateWAMessageContent has a
            // long if/else chain of recognized content shapes and NO branch for
            // a bare `protocolMessage` key, so it falls through to
            // prepareWAMessageMedia, finds no media key, and throws
            // Boom('Invalid media type'). relayMessage takes the finished
            // proto.IMessage directly and skips content generation entirely.
            await sock.relayMessage(chatId, content, { messageId: generateMessageID() });

            return reply(
                `🎨 *Theme set to ${label}.*\n\n` +
                    'Open this chat on your phone to check.\n\n' +
                    '_Only your account is affected — WhatsApp does not let a_\n' +
                    '_linked device theme anyone else’s screen._\n\n' +
                    '_If nothing changed, the server dropped it. That part cannot be_\n' +
                    '_confirmed from here; no linked-device library has ever been_\n' +
                    '_able to prove otherwise._',
            );
        } catch (err) {
            return reply(`❌ Failed to set the theme.\n\n_${err?.message || 'unknown error'}_`);
        }
    },
};

module.exports = chatTheme;
module.exports.PRESETS = PRESETS;
module.exports.ALIASES = ALIASES;
module.exports.TYPE_CHAT_THEME_SETTING = TYPE_CHAT_THEME_SETTING;
module.exports.parseArgb = parseArgb;
module.exports.themeSupport = themeSupport;
module.exports.usageText = usageText;
