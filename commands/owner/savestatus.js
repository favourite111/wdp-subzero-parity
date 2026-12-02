const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const database = require('../../database');
const { unwrapMessage, getMessageContextInfo, isViewOnceMessage } = require('../../utils/viewOnce/viewOnce');

const HAPPY_EMOJI_RE = /^\s*[\p{Extended_Pictographic}\u200d\ufe0f\u20e3\s]+\s*$/u;
const inFlightTriggers = new Set();
const completedTriggers = new Map();
const TRIGGER_DEDUPE_MS = 10 * 60 * 1000;

const SAVE_TRIGGERS = [
    /^\s*(save|send)\s*$/i,
    /^\s*(hello|hey|hi)\s*$/i,
    HAPPY_EMOJI_RE,
];
function isSaveTrigger(text) {
    if (!text || !text.trim()) return false;
    return SAVE_TRIGGERS.some(re => re.test(text.trim()));
}

function getBotSelfJid(sock) {
    const raw = sock?.user?.id;
    if (!raw) return null;
    const user = raw.split(':')[0].split('@')[0];
    return `${user}@s.whatsapp.net`;
}

async function downloadStatus(statusMsg) {
    const content = unwrapMessage(statusMsg);

    const mediaMap = {
        imageMessage:    'image',
        videoMessage:    'video',
        audioMessage:    'audio',
        stickerMessage:  'sticker',
        documentMessage: 'document',
    };

    for (const [key, type] of Object.entries(mediaMap)) {
        if (!content[key]) continue;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const stream = await downloadContentFromMessage(content[key], type);
                const chunks = [];
                for await (const chunk of stream) chunks.push(chunk);
                const buffer = Buffer.concat(chunks);
                if (!buffer.length) throw new Error('Empty status media download');
                return {
                    buffer,
                    type,
                    mime:    content[key].mimetype || '',
                    caption: content[key].caption  || '',
                    ext: { image: '.jpg', video: '.mp4', audio: '.mp3', sticker: '.webp', document: '.bin' }[type] || '.bin',
                };
            } catch (_) {
                if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 150));
            }
        }
    }

    const text = content.conversation || content.extendedTextMessage?.text || '';

    if (text) return { type: 'text', text };

    return null;
}

async function sendSavedStatus(sock, chatId, media) {
    if (!media) {
        return sock.sendMessage(chatId, { text: '❌ Could not download status. It may have expired.' }).catch(() => {});
    }

    if (media.type === 'text') {
        await sock.sendMessage(chatId, { text: media.text });
        return;
    }

    const caption = media.caption || undefined;

    if (media.type === 'image') {
        await sock.sendMessage(chatId, { image: media.buffer, caption });
    } else if (media.type === 'video') {
        await sock.sendMessage(chatId, { video: media.buffer, caption, gifPlayback: false });
    } else if (media.type === 'audio') {
        await sock.sendMessage(chatId, { audio: media.buffer, mimetype: media.mime || 'audio/mp4', ptt: false });
    } else if (media.type === 'sticker') {
        await sock.sendMessage(chatId, { sticker: media.buffer });
    } else {
        await sock.sendMessage(chatId, {
            document: media.buffer,
            mimetype: media.mime || 'application/octet-stream',
            fileName: `status${media.ext}`,
            caption
        });
    }
}

async function forwardToSelf(sock, selfJid, media) {
    if (!selfJid || !media || (media.buffer && media.buffer.length === 0)) return false;
    try {
        await sendSavedStatus(sock, selfJid, media);
        return true;
    } catch (_) {}
    return false;
}
async function handleStatusReply(sock, msg) {
    try {
        const from = msg.key.remoteJid || '';
        if (!from.endsWith('@s.whatsapp.net') && !from.endsWith('@lid')) return false;

        const content = unwrapMessage(msg.message);
        const isStickerReply = !!(content.stickerMessage || content.lottieStickerMessage);
        const ctx = getMessageContextInfo(msg.message);

        if (!ctx || ctx.remoteJid !== 'status@broadcast') return false;

        const text = content.conversation || content.extendedTextMessage?.text || '';

        if (!isStickerReply && !isSaveTrigger(text)) return false;

        let quotedMsg = ctx.quotedMessage;
        let storedOriginal = null;
        if (ctx.stanzaId) {
            const key = {
                remoteJid: ctx.remoteJid,
                remoteJidAlt: ctx.remoteJidAlt || msg.key?.remoteJidAlt,
                participant: ctx.participant,
                id: ctx.stanzaId,
            };
            storedOriginal = sock?.botStore?.getMessageForKey?.(key)?.message || null;
        }
        quotedMsg ||= storedOriginal;
        if (!quotedMsg) return false;
        // View-once status recovery is handled by the shared reveal flow after
        // this status-save hook returns false to the main message handler.
        if (isViewOnceMessage(quotedMsg) || isViewOnceMessage(storedOriginal)) return false;

        const triggerId = msg.key?.id;
        const dedupeKey = triggerId ? `${from}\u0000${triggerId}` : null;
        const now = Date.now();
        for (const [key, completedAt] of completedTriggers) {
            if (now - completedAt >= TRIGGER_DEDUPE_MS) completedTriggers.delete(key);
        }
        if (dedupeKey && (inFlightTriggers.has(dedupeKey) || completedTriggers.has(dedupeKey))) return true;
        if (dedupeKey) inFlightTriggers.add(dedupeKey);

        try {
            const media = await downloadStatus(quotedMsg);
            if (!media || (media.buffer && media.buffer.length === 0)) return false;
            const saved = await forwardToSelf(sock, getBotSelfJid(sock), media);
            if (!saved) return false;

            if (dedupeKey) {
                completedTriggers.set(dedupeKey, Date.now());
                while (completedTriggers.size > 500) {
                    completedTriggers.delete(completedTriggers.keys().next().value);
                }
            }
            await sock.sendMessage(from, { react: { text: '💾', key: msg.key } }).catch(() => {});
            return true;
        } finally {
            if (dedupeKey) inFlightTriggers.delete(dedupeKey);
        }
    } catch (_) {
        return false;
    }
}

module.exports = {
    name: 'savestatus',
    aliases: ['save', 'savest', 'dlstatus'],
    category: 'owner',
    description: 'Save a WhatsApp status by replying to it — saved copy goes to your own chat only',
    usage: '.savestatus — reply to a forwarded status message',
    ownerOnly: false,

    isSaveTrigger,
    handleStatusReply,

    async execute(sock, msg, args, extra) {
        try {
            const chatId = extra.from;

            const ctx = getMessageContextInfo(msg.message);
            const quotedMsg = ctx?.quotedMessage;

            if (!quotedMsg) {
                if (extra.forwardToSelf) return;
                return extra.reply(
                    `💾 *Save Status*\n\n` +
                    `Reply to a status message with:\n` +
                    `  *${database.getBotSetting('prefix')}save* — manual save\n` +
                    `  _Or just reply with:_ save · send · hello · hey · 😊\n\n` +
                    `_Saved copy is sent to your own chat only._`
                );
            }

            await sock.sendMessage(chatId, { react: { text: '💾', key: msg.key } }).catch(() => {});

            const media = await downloadStatus(quotedMsg);
            await forwardToSelf(sock, getBotSelfJid(sock), media);

        } catch (error) {
            await extra.reply(`❌ Failed to save status:\n${error.message}`);
        }
    }
};
