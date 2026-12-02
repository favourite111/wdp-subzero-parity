const { loadCommands } = require('../../utils/commands/commandLoader');
const { generateWAMessageFromContent } = require('@whiskeysockets/baileys');
const { sendButtons } = require('../../utils/juneButtons');
const { applyFont } = require('../../utils/text/fontConverter');
const fs = require('fs');
const path = require('path');
const os = require('os');
const db = require('../../database');
const { createFakeContact } = require('../../utils/fakeReply');

const MENU_SETTINGS_FILE = path.join(__dirname, '../../data/menuSettings.json');

const detectPlatform = () => {
  if (process.env.JHP_PLATFORM) return "🚴 𝗝.𝗛.𝗣";
  if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID) return "🚉 Railway";
  if (process.env.DYNO) return "☁️ Heroku";
  if (process.env.RENDER) return "⚡ Render";
  if (process.env.REPL_ID || process.env.REPL_SLUG) return "🔵 Replit";
  if (process.env.PREFIX && process.env.PREFIX.includes("termux")) return "📱 Termux";
  if (process.env.PORTS && process.env.CYPHERX_HOST_ID) return "🌀 CypherX Platform";
  if (process.env.P_SERVER_UUID) return "🖥️ Panel";
  if (process.env.LXC) return "📦 Linux Container (LXC)";
  switch (os.platform()) {
    case "win32": return "🪟 Windows";
    case "darwin": return "🍎 macOS";
    case "linux": return "🐧 Linux";
    default: return "❓ Unknown";
  }
};

function getMenuStyle() {
  // SQLite is the source of truth — .setmenu writes there via database.js.
  // The runtime store and data/menuSettings.json are legacy fallbacks kept
  // so existing deployments do not lose their style on upgrade.
  try {
    const db = require('../../database');
    const stored = db.getMenuSettings ? db.getMenuSettings() : null;
    if (stored && stored.menuStyle) return String(stored.menuStyle);
  } catch { /* fall through to the legacy sources below */ }

  try {
    const runtimeSettings = require('../../utils/settings');
    const fromStore = runtimeSettings.get('menuStyle');
    if (fromStore && fromStore !== '1') return fromStore;
    if (!fs.existsSync(MENU_SETTINGS_FILE)) return fromStore || '3';
    return JSON.parse(fs.readFileSync(MENU_SETTINGS_FILE, 'utf8')).menuStyle || fromStore || '1';
  } catch {
    return '1';
  }
}

function formatUptime() {
  const s = Math.floor(process.uptime());
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  parts.push(`${sec}s`);
  return parts.join(' ');
}

function formatMemory(bytes) {
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
  return (bytes / 1024).toFixed(0) + ' KB';
}

const progressBar = (used, total, size = 10) => {
  const percentage = Math.round((used / total) * size);
  const bar = '█'.repeat(percentage) + '░'.repeat(size - percentage);
  return `[${bar}] ${Math.round((used / total) * 100)}%`;
};

const CATEGORY_ORDER = [
  'general', 'ai', 'admin', 'owner', 'media',
  'sports', 'fun', 'utility', 'anime', 'textmaker',
];

const CATEGORY_LABELS = {
  general:   'GEN-CMD',
  ai:        'AI-CMD',
  admin:     'ADM-CMD',
  owner:     'OWN-CMD',
  media:     'MEDIA-CMD',
  sports:    'SPORT-CMD',
  fun:       'FUN-CMD',
  utility:   'UTIL-CMD',
  anime:     'ANIME-CMD',
  textmaker: 'MAKER-CMD',
};

function buildMenuText(categories, extra, totalCount, speed) {
  const prefix = db.getBotSetting('prefix');
  const bot = db.getBotSetting('botName') || 'JuneX-Ultra';
  const ownerName = (Array.isArray(db.getOwnerNames()) ? db.getOwnerNames()[0] : db.getOwnerNames()) || 'Bot Owner';
  const hostName = detectPlatform();
  const uptimeFormatted = formatUptime();
  const { getModeLabel } = require('../../utils/botMode');
  const currentMode = getModeLabel();
  const totalMemory = os.totalmem();
  const botUsedMemory = process.memoryUsage().rss;
  const systemUsedMemory = totalMemory - os.freemem();
  const readmore = String.fromCharCode(8206).repeat(4001);
  const ping = Number.isInteger(speed) ? `${speed}` : speed.toFixed(2);

  // Header display toggles, set with:
  //   .setmenu <memory|uptime|plugins|progress> <on|off>
  // Stored in SQLite by database.js. If the lookup fails for any reason we
  // fall back to showing everything, which is the previous behaviour.
  let show = {
    showUptime: true,
    showMemory: true,
    showProgressBar: true,
    showPluginCount: true,
  };
  try {
    const db = require('../../database');
    if (db.getMenuSettings) show = { ...show, ...db.getMenuSettings() };
  } catch { /* keep defaults */ }

  let menu =  `┏━━❐◈  ${bot} ◈\n`;
  menu += `┃ *ᴘʀᴇꜰɪx:* [ ${prefix} ]\n`;
  menu += `┃ *ᴏᴡɴᴇʀ:* ${ownerName}\n`;
  menu += `┃ *ᴍᴏᴅᴇ:* ${currentMode}\n`;
  menu += `┃ *ᴘʟᴀᴛꜰᴏʀᴍ:* ${hostName}\n`;
  menu += `┃ *ꜱᴘᴇᴇᴅ:* ${ping} ms\n`;
  if (show.showUptime) menu += `┃ *ᴜᴘᴛɪᴍᴇ:* ${uptimeFormatted}\n`;
  menu += `┃ *Vᴇʀꜱɪᴏɴ:* v${db.VERSION}\n`;
  if (show.showMemory) menu += `┃ *ᴜꜱᴀɢᴇ:* ${formatMemory(botUsedMemory)} of ${formatMemory(totalMemory)}\n`;
  if (show.showProgressBar) menu += `┃ *ʀᴀᴍ:* ${progressBar(systemUsedMemory, totalMemory)}\n`;
  if (show.showPluginCount) menu += `┃ *Cᴏᴍᴍᴀɴᴅꜱ:* ${totalCount}\n`;
  menu += `┗❐\n${readmore}\n`;

  const allCategoryKeys = Object.keys(categories).filter(k => categories[k]?.length > 0);
  const ordered = [
    ...CATEGORY_ORDER.filter(k => allCategoryKeys.includes(k)),
    ...allCategoryKeys.filter(k => !CATEGORY_ORDER.includes(k)).sort(),
  ];

  let sectionIndex = 0;
  for (const key of ordered) {
    const cmds = categories[key];
    if (!cmds || cmds.length === 0) continue;
    const label = (CATEGORY_LABELS[key] || `${key.toUpperCase()}-CMD`);
    menu += `┏━━❐◈  \`${label}\` ◈\n`;
    for (const cmd of cmds) {
      menu += `┃◈${cmd.name}\n`;
    }
    menu += `┗❐\n`;
    sectionIndex++;
    if (sectionIndex % 3 === 0) {
      menu += `${readmore}\n`;
    } else {
      menu += `\n`;
    }
  }

  return menu;
}

function getThumbnail() {
  // 1) Custom image stored in SQLite via .setmenuimage (source of truth)
  try {
    const db = require('../../database');
    const menuImage = db.getMenuImageSettings ? db.getMenuImageSettings() : null;
    if (menuImage && menuImage.custom && menuImage.imageData) {
      let b64 = String(menuImage.imageData).trim();
      if (b64.startsWith('data:')) b64 = b64.slice(b64.indexOf(',') + 1);
      const buf = Buffer.from(b64, 'base64');
      if (buf && buf.length) return buf;
    }
  } catch (_) { /* fall through to defaults */ }

  // 2) Legacy file-based custom image
  const customPath = path.join(__dirname, '../../data/custom_menu.jpg');
  if (fs.existsSync(customPath)) {
    try { return fs.readFileSync(customPath); } catch {}
  }

  // 3) Bundled default images
  const defaults = [
    path.join(__dirname, '../../utils/media/menu1.jpg'),
    path.join(__dirname, '../../utils/media/menu2.jpg'),
    path.join(__dirname, '../../utils/media/menu3.jpg'),
    path.join(__dirname, '../../utils/media/menu4.jpg'),
    path.join(__dirname, '../../utils/media/menu5.jpg'),
    path.join(__dirname, '../../utils/media/bot_image.jpg'),
  ];
  const available = defaults.filter(p => { try { return fs.existsSync(p); } catch { return false; } });
  if (!available.length) return null;
  const picked = available[Math.floor(Math.random() * available.length)];
  try { return fs.readFileSync(picked); } catch { return null; }
}

module.exports = {
  name: 'menu',
  aliases: ['menulist', 'fullmenu'],
  category: 'general',
  description: 'Show all available commands',
  usage: '.menu',

  async execute(sock, msg, args, extra) {
    try {
      const commands = loadCommands();
      const categories = {};
      let uniqueCount = 0;

      commands.forEach((cmd, name) => {
        if (cmd.name === name) {
          if (!categories[cmd.category]) categories[cmd.category] = [];
          categories[cmd.category].push(cmd);
          uniqueCount++;
        }
      });

      const menustyle = getMenuStyle();
      const fakeQuoted = createFakeContact(msg);

      // ── Loading message ─────────────────────────────────────────────────
      const loadingMsg = await sock.sendMessage(extra.from, {
        text: applyFont('⏳ Loading....')
      }, { quoted: fakeQuoted });

      const markDone = () => sock.sendMessage(extra.from, {
        text: applyFont(`_${db.getBotSetting('botName')}..._`),
        edit: loadingMsg.key
      }).catch(() => {});

      const msgTimestamp = msg.messageTimestamp
        ? msg.messageTimestamp * 1000
        : Date.now();
      const speedMs = Date.now() - msgTimestamp;

      const menulist = buildMenuText(categories, extra, uniqueCount, speedMs);
      const tylorkids = getThumbnail();
      const botname = db.getBotSetting('botName') || 'June Ultra';
      const ownername = (Array.isArray(db.getOwnerNames()) ? db.getOwnerNames()[0] : db.getOwnerNames()) || 'Bot Owner';
      const social = db.getSocialLinks ? db.getSocialLinks() : db.SOCIAL;
      const plink = social?.github || 'https://github.com';
      const chatId = extra.from;
      const socialFooter = `\n\n🔗 *GitHub:* ${plink}\n📸 *Instagram:* ${social?.instagram || 'https://instagram.com'}`;
      const fullMenu = applyFont(menulist + socialFooter + `\n> ${db.getBotSetting('botName')}`);
      // Styles 2 & 3: menu body only, the "Powered by" footer is the sole footer
      const plainMenu = applyFont(menulist);
      const supreme = `Powered by ${ownername}`;

      if (menustyle === '1') {
        // ── Document carrying the menu, logo as the document thumbnail ──
        // The ad-reply card is gone here for the same reason as style 3: it is
        // WhatsApp's advertising construct, and document + externalAdReply is
        // accepted by the server and then never rendered for the recipient.
        // A real `jpegThumbnail` on the document gives the same logo preview.
        // `fileLength` is gone too: it declared ~9.9 MB for a PNG of a few KB,
        // which is why the download broke for anyone who tapped it.
        await sock.sendMessage(chatId, {
          document: { url: "https://i.ibb.co/2W0H9Jq/avatar-contact.png" },
          caption: fullMenu,
          mimetype: "application/zip",
          fileName: `${botname}.zip`,
          ...(Buffer.isBuffer(tylorkids) ? { jpegThumbnail: tylorkids } : {}),
          contextInfo: { mentionedJid: [extra.sender] },
        }, { quoted: fakeQuoted });
        await markDone();

      } else if (menustyle === '2') {
        // ── Text only + cta_url (Open Repo) button, "Powered by" footer only ──
        const repoUrl = social?.github || 'https://github.com';
        try {
          await sendButtons(sock, chatId, {
            text: plainMenu,
            footer: supreme,
            mentions: [extra.sender],
            buttons: [
              {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                  display_text: '🔗 𝙾𝙿𝙴𝙽 𝚁𝙴𝙿𝙾',
                  url: repoUrl,
                }),
              },
            ],
          }, { quoted: fakeQuoted });
        } catch {
          // Fallback: plain text if buttons fail
          await sock.sendMessage(chatId, {
            text: plainMenu,
            footer: supreme,
            mentions: [extra.sender],
          }, { quoted: fakeQuoted });
        }
        await markDone();

      } else if (menustyle === '3') {
        // ── Text + image header + cta_url (Open Repo) + ping button, "Powered by" footer only ──
        const prefix  = db.getBotSetting('prefix') || '.';
        const repoUrl = social?.github || 'https://github.com';

        // The ad-reply card is deliberately absent from this payload: WhatsApp
        // classifies an externalAdReply as an advertisement, and once the message
        // is interactive too it is rendered as the "secure service from Meta"
        // notice instead of the menu. Confirmed by A/B test — with the card the
        // menu never arrived outside the owner DM, without it it lands everywhere.
        // Do not "restore" it here. A plain link in the text gives the same
        // preview effect without the business classification.
        await sendButtons(sock, chatId, {
          image: tylorkids ? { buffer: tylorkids, mimetype: 'image/jpeg' } : undefined,
          text: plainMenu,
          footer: supreme,
          mentions: [extra.sender],
          buttons: [
            {
              name: 'cta_url',
              buttonParamsJson: JSON.stringify({
                display_text: '🔗 𝙾𝙿𝙴𝙽 𝚁𝙴𝙿𝙾',
                url: repoUrl,
              }),
            },
            {
              id:   `${prefix}ping`,
              text: '📍 𝙿𝙸𝙽𝙶',
            },
          ],
        }, { quoted: fakeQuoted });
        await markDone();

      } else if (menustyle === '4') {
        await sock.sendMessage(chatId, {
          image: tylorkids || { url: "https://i.ibb.co/2W0H9Jq/avatar-contact.png" },
          caption: fullMenu,
          mentions: [extra.sender],
        }, { quoted: fakeQuoted });
        await markDone();

      } else if (menustyle === '5') {
        try {
          let massage = generateWAMessageFromContent(chatId, {
            viewOnceMessage: {
              message: {
                interactiveMessage: {
                  body: { text: null },
                  footer: { text: fullMenu },
                  nativeFlowMessage: { buttons: [{ text: null }] },
                },
              },
            },
          }, { quoted: fakeQuoted, userJid: sock.user?.id });
          await sock.relayMessage(chatId, massage.message, { messageId: massage.key.id });
          await markDone();
        } catch {
          await sock.sendMessage(chatId, { text: fullMenu, mentions: [extra.sender] }, { quoted: fakeQuoted });
          await markDone();
        }

      } else if (menustyle === '6') {
        // ── "Payment request" framing, sent as a native-flow interactive ──
        // requestPaymentMessage is a business-account construct: a personal
        // number gets "Payment message · Amount unavailable", and the note that
        // carries the menu is dropped for the recipient — the menu never lands.
        // The header keeps the payment look while going through the path that
        // actually renders everywhere (the same one style 3 now uses).
        const prefix6  = db.getBotSetting('prefix') || '.';
        const repoUrl6 = social?.github || 'https://github.com';
        try {
          await sendButtons(sock, chatId, {
            title: '💳 𝗣𝗔𝗬𝗠𝗘𝗡𝗧 𝗥𝗘𝗤𝗨𝗘𝗦𝗧',
            text: fullMenu,
            footer: supreme,
            mentions: [extra.sender],
            buttons: [
              {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                  display_text: '🔗 𝙾𝙿𝙴𝙽 𝚁𝙴𝙿𝙾',
                  url: repoUrl6,
                }),
              },
              {
                id:   `${prefix6}ping`,
                text: '📍 𝙿𝙸𝙽𝙶',
              },
            ],
          }, { quoted: fakeQuoted });
          await markDone();
        } catch {
          await sock.sendMessage(chatId, { text: fullMenu, mentions: [extra.sender] }, { quoted: fakeQuoted });
          await markDone();
        }

      } else {
        await sock.sendMessage(chatId, {
          text: fullMenu,
          mentions: [extra.sender],
        }, { quoted: fakeQuoted });
        await markDone();
      }

    } catch (error) {
      console.error('Menu error:', error);
      await extra.reply(`❌ Error: ${error.message}`);
    }
  }
};
