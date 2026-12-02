'use strict';

function normalizeJid(jid) {
  return String(jid || '').split(':')[0].split('@')[0];
}

function timestampSeconds(value) {
  const number = typeof value?.toNumber === 'function' ? value.toNumber() : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : null;
}

function getQuotedContext(msg) {
  const message = msg.message?.ephemeralMessage?.message || msg.message;
  return [
    message?.extendedTextMessage?.contextInfo,
    message?.imageMessage?.contextInfo,
    message?.videoMessage?.contextInfo,
    message?.audioMessage?.contextInfo,
    message?.documentMessage?.contextInfo,
    message?.stickerMessage?.contextInfo,
    message?.buttonsResponseMessage?.contextInfo,
    message?.listResponseMessage?.contextInfo,
    message?.templateButtonReplyMessage?.contextInfo,
    message?.contextInfo,
  ].find((context) => context?.stanzaId) || null;
}

function resolveQuotedMessage(sock, msg, jid) {
  const context = getQuotedContext(msg);
  if (!context) return null;

  const stored = sock.botStore?.messages?.get?.(jid)?.get?.(context.stanzaId);
  if (stored?.key?.id) {
    return { context, key: { ...stored.key, remoteJid: jid }, timestamp: stored.messageTimestamp };
  }

  const participant = context.participant;
  // Without a stored key or sender JID the direction of a DM quote is
  // unknowable. Refuse to guess so the wrong message is never deleted.
  if (!participant) return null;

  const ownIds = new Set([sock.user?.id, sock.user?.lid].map(normalizeJid).filter(Boolean));
  return {
    context,
    key: {
      remoteJid: jid,
      id: context.stanzaId,
      fromMe: ownIds.has(normalizeJid(participant)),
      participant: jid.endsWith('@g.us') ? participant : undefined,
    },
    timestamp: null,
  };
}

module.exports = {
  name: 'deleteforme',
  aliases: ['delme'],
  category: 'owner',
  description: 'Delete a replied-to message from the bot account only',
  usage: '.deleteforme (reply to a message)',
  ownerOnly: true,
  groupOnly: false,

  async execute(sock, msg, args, extra) {
    const jid = extra.from || msg.key?.remoteJid;
    const target = resolveQuotedMessage(sock, msg, jid);
    if (!target) {
      return await extra.reply('❌ Reply to a message the bot has stored, then use `.deleteforme` (or `.delme`).');
    }

    const timestamp = timestampSeconds(target.timestamp) || Math.floor(Date.now() / 1000);
    try {
      // Prefer the ZIP fork’s helper, otherwise use the standard Baileys
      // delete-for-me app-state patch.
      if (typeof sock.deleteMessageForMe === 'function') {
        await sock.deleteMessageForMe(jid, target.key, timestamp);
      } else if (typeof sock.chatModify === 'function') {
        await sock.chatModify({
          deleteForMe: { deleteMedia: true, key: target.key, timestamp },
        }, jid);
      } else {
        return await extra.reply('❌ This Baileys runtime does not support delete-for-me.');
      }

      await sock.sendMessage(jid, { react: { text: '🗑️', key: msg.key } });
      await extra.reply('🗑️ Message deleted for the bot account only.');
    } catch (error) {
      await extra.reply(
        `❌ Could not delete that message for the bot account: ${error?.message || 'unknown error'}\n\n` +
        'This operation needs the account’s app-state sync keys.'
      );
    }
  },
};
