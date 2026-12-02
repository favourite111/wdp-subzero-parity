const database = require('../database');

function createFakeContact(msg) {
  const botName = database.getBotSetting('botName') || 'JUNE-X';
  const sender = msg?.key?.participant || msg?.key?.remoteJid || '';
  const participantId = sender || 'unknown';
  const cleanId = String(participantId).split(':')[0].split('@')[0] || '0';
  const pushName = (msg?.pushName && String(msg.pushName).trim()) || botName;

  return {
    key: {
      fromMe: false,
      participant: '0@s.whatsapp.net',
      remoteJid: msg?.key?.remoteJid || '0@s.whatsapp.net',
    },
    message: {
      contactMessage: {
        displayName: pushName,
        vcard: `BEGIN:VCARD\nVERSION:3.0\nN:;${pushName};;;;\nFN:${pushName}\nitem1.TEL;waid=${cleanId}:${cleanId}\nitem1.X-ABLabel:Ponsel\nEND:VCARD`,
      },
    },
  };
}

function fakeReplyOptions(msg, options = {}) {
  return {
    ...options,
    quoted: options.quoted || createFakeContact(msg),
  };
}

module.exports = { createFakeContact, fakeReplyOptions };
