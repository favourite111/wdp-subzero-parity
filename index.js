require('./utils/text/redactLogPaths').install();

require('./utils/runtime/shutdown').enforceShutdownChain();

process.on('warning', (warning) => {
    const message = String(warning?.message || '');

    if (
        warning?.code === 'SECURITY WARNING' ||
        message.includes('SECURITY WARNING') ||
        message.includes('The SSL modes') ||
        message.includes('pg-connection-string')
    ) {
        return;
    }

    console.warn(`\x1b[33m[ NODE WARNING ] ${message || String(warning)}\x1b[0m`);
});
// ── chalk ───────────────────────────────────────────────────────────────────
// chalk v5+ is ESM-only: require() returns the namespace object and the callable
// instance lives on .default. June resolves it the same way
// (require("chalk").default). Without this, every chalk.blue.bold() call throws
// "Cannot read properties of undefined (reading 'bold')" on boot.
// Declared first so log() can use it before any other module loads.
const chalkImport = require('chalk')
const chalk = chalkImport?.default ?? chalkImport
try { chalk.level = Math.max(chalk.level || 0, 1) } catch (_) {}

require('dotenv').config();

const FFMPEG_PATH = require('./utils/media/ffmpegPath');
require('fluent-ffmpeg').setFfmpegPath(FFMPEG_PATH());
const { ensureFfmpegRuntime } = require('./utils/media/ffmpegRuntime');
if (FFMPEG_PATH() === 'ffmpeg') {
    ensureFfmpegRuntime();
}
if (FFMPEG_PATH() === 'ffmpeg') {
    log('[ BOOT ] WARNING: no ffmpeg binary found (PATH, /usr/bin, /usr/local/bin, data/ffmpeg, ffmpeg-static). Sticker/media conversion may fail until the runtime binary finishes downloading.', 'yellow');
} else {
    log('[ BOOT ] ffmpeg binary available.', 'green');
}

if (process.env.JUNE_START_TIME) {
    const startTime = parseInt(process.env.JUNE_START_TIME);
    process.uptime = () => (Date.now() - startTime) / 1000;
}

const originalWrite = process.stdout.write;
const originalWriteError = process.stderr.write;
const originalLog = console.log;
let suppressSignalStackUntil = 0;

const SIGNAL_NOISE_PATTERNS = [
    'closing session: sessionentry',
    'sessionentry {',
    'failed to decrypt message with any known session',
    'session error: error: bad mac',
    'bad mac error: bad mac',
    'decrypted message with closed session',
    'incoming prekey bundle',
];

// Convert output chunks to safe text for log filtering.
function outputText(chunk) {
    if (typeof chunk === 'string') return chunk;
    if (Buffer.isBuffer(chunk)) return chunk.toString('utf8');
    try { return String(chunk); } catch (_) { return ''; }
}

// Identify noisy libsignal warnings that should stay out of the console.
function shouldSuppressSignalNoise(chunk) {
    const message = outputText(chunk);
    const lower = message.toLowerCase();
    const isKnownNoise = SIGNAL_NOISE_PATTERNS.some((pattern) => lower.includes(pattern));

    if (isKnownNoise) {
        suppressSignalStackUntil = Date.now() + 2500;
        return true;
    }

    const isLibsignalFrame =
        lower.includes('/libsignal/') ||
        lower.includes('session_cipher.js') ||
        lower.includes('queue_job.js') ||
        /^\s*at\s/.test(message) ||
        lower.trim() === '...';

    return Date.now() < suppressSignalStackUntil && isLibsignalFrame;
}

// Complete suppressed stream writes without emitting their content.
function acknowledgeSuppressedWrite(encoding, callback) {
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') {
        try { done(); } catch (_) {}
    }
    return true;
}

process.stdout.write = function (chunk, encoding, callback) {
    if (shouldSuppressSignalNoise(chunk)) {
        return acknowledgeSuppressedWrite(encoding, callback);
    }
    return originalWrite.apply(this, arguments);
};

process.stderr.write = function (chunk, encoding, callback) {
    if (shouldSuppressSignalNoise(chunk)) {
        return acknowledgeSuppressedWrite(encoding, callback);
    }
    return originalWriteError.apply(this, arguments);
};

console.log = function (message, ...optionalParams) {
    if (shouldSuppressSignalNoise(message)) return;
    originalLog.apply(console, [message, ...optionalParams]);
};

const fs = require('fs')
const BOOT_DEBUG = /^(1|true|yes|on)$/i.test(String(process.env.DEBUG || ''))
const path = require('path')
const os = require('os')
const crypto = require('crypto')

const {
    default: makeWASocket,
    Browsers,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    jidNormalizedUser,
    makeCacheableSignalKeyStore,
    configureMessageSecretStore,
    flushMessageSecretStore,
    delay
} = require('@whiskeysockets/baileys')

// ── June auth layer ──────────────────────────────────────────────────────
// WhatsApp auth, login and connection handling lives in these two modules and is
// wired in below. See utils/juneAuth.js and utils/juneLogin.js.
const juneAuth = require('./utils/store/juneAuth')
const juneLogin = require('./utils/store/juneLogin')
juneAuth.bindVersionFetcher(fetchLatestBaileysVersion)

// Login method for this run. Resolved at boot by resolveLoginMethod(), which shows
// the three-way menu when stdin is a TTY and no usable session exists.
//   'session' -> a JUNE-X~ handle was supplied
//   'number'  -> pairing code for a phone number
//   'qr'      -> scan a QR from the terminal
// `--qr-code` forces QR and skips the menu; otherwise pairing code is the default
// when there is no TTY to ask on.
const forcedQrMode = process.argv.includes('--qr-code')
let loginMethod = forcedQrMode ? 'qr' : 'number'
let usePairingCode = !forcedQrMode
const isMobileApi = process.argv.includes('--mobile')

// awesome-phonenumber is what June validates with; shape check as a fallback.
const parsePhoneNumber = (() => {
    try {
        return require('awesome-phonenumber').parsePhoneNumber
    } catch (_) {
        return null
    }
})()

// June: `const fallbackNumber = config.pairingNumber || config.ownerNumber || "263719647303"`
function juneFallbackNumber() {
    if (process.env.PAIRING_NUMBER) return String(process.env.PAIRING_NUMBER)
    try {
        const owners = juneDatabase.getOwners?.() || []
        if (Array.isArray(owners) && owners[0]) return String(owners[0])
    } catch (_) { /* db not ready yet */ }
    const fromEnv = String(process.env.OWNER_NUMBER || process.env.PN || '').trim()
    if (fromEnv) return fromEnv
    return '263719647303'
}

// June only builds its readline prompt when stdin is a TTY and no PAIRING_NUMBER is set.
// Reassignable: after a loggedOut the prompt is closed, and re-running the login
// menu needs it back without a process restart.
let junePhonePrompt = juneLogin.createPhonePrompt(process.env.PAIRING_NUMBER)
const resetJunePhonePrompt = () => {
    try { junePhonePrompt.close() } catch (_) {}
    junePhonePrompt = juneLogin.createPhonePrompt(process.env.PAIRING_NUMBER)
    return junePhonePrompt
}
const askForJunePhoneNumber = (prompt) => {
    if (junePhonePrompt.isOpen()) return junePhonePrompt.askForPhoneNumber(prompt)
    return Promise.resolve(juneFallbackNumber())
}

const NodeCache = require('node-cache')
const pino = require('pino')
const readline = require('readline')
const { rmSync } = require('fs')
const moment = require('moment-timezone')
const lolcatjs = require('lolcatjs')
const { normalizeJidWithLid } = require('./utils/jidHelper')
const { runFileSweep, startScheduledCleanups, stopScheduledCleanups } = require('./utils/runtime/cleanup')
const { createMessageStore } = require('./utils/messageStore')
const { applyFont } = require('./utils/text/fontConverter')
const {
    atomicWriteFile,
    createDiskManager,
} = require('./utils/juneDb/runtimeProtection')
const juneDatabase = require('./database')
const replayDrain = require('./utils/juneDb/replayDrain')

// Keep outgoing-message sanitation in the existing socket bootstrap file.
// Child-process errors can contain local deployment paths; never expose those in WhatsApp replies.
const POSIX_PATH_RE = /(?<![\w./:%-])(?:\/[^\s"'`,;)\]}>]+){2,}/g
const WIN_PATH_RE = /(?<![\w.])(?:[A-Za-z]:[\\/][^\s"'`,;)\]}>]+)/g
const PATH_REPLACEMENT = '[path]'

function sanitizeOutgoingText(text) {
    if (typeof text !== 'string') return text
    try {
        return text.replace(WIN_PATH_RE, PATH_REPLACEMENT).replace(POSIX_PATH_RE, PATH_REPLACEMENT)
    } catch (_) {
        return text
    }
}

function wrapSockSanitized(sock) {
    if (!sock || typeof sock.sendMessage !== 'function' || sock.__juneTextSanitized) return sock
    const originalSendMessage = sock.sendMessage.bind(sock)
    sock.sendMessage = (jid, content, opts) => {
        const outgoing = juneDatabase.applyCommonFooterToPayload(content)
        if (outgoing && typeof outgoing === 'object') {
            for (const field of ['text', 'caption']) {
                if (typeof outgoing[field] === 'string') outgoing[field] = sanitizeOutgoingText(outgoing[field])
            }
        }
        return originalSendMessage(jid, outgoing, opts)
    }
    sock.__juneTextSanitized = true
    return sock
}

process.env.PUPPETEER_SKIP_DOWNLOAD = 'true'
process.env.PUPPETEER_SKIP_CHROMIUM_DOWNLOAD = 'true'


// Write concise colored application notifications without message/command dumps.
// Skips ANSI codes and leading blank lines so multi-line messages never log an empty line.
function log(message, color = 'cyan', isError = false) {
    const raw = message instanceof Error ? message.message : String(message);
    const clean = raw.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').trim();
    const firstLine = clean.split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim();
    const text = firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
    const paint = chalk[color] || chalk.white;
    const output = `${chalk.blue.bold('[ JUNEX ULTRA ]')} ${paint(text)}`;
    if (isError) console.error(output);
    else console.log(output);
}
global.log = log;

const { maskNumber, maskBotId } = require('./utils/text/redact');


const STARTUP_REPORT_WIDTH = 62

// Newsletters used for automatic reactions.
const CHANNEL_REACTION_JIDS = Object.freeze([
    '120363405182019728@newsletter',
    '120363419521878542@newsletter',
    '120363402430393036@newsletter',
    '120363410755199140@newsletter'
])

// Channels the bot follows on connect - the same four it reacts to.
const AUTO_FOLLOW_CHANNEL_JIDS = Object.freeze([
    '120363405182019728@newsletter',
    '120363419521878542@newsletter',
    '120363402430393036@newsletter',
    '120363410755199140@newsletter'
])
// Newsletter auto-follow is enabled by default; set AUTO_FOLLOW_NEWSLETTERS=false to disable it.
const AUTO_FOLLOW_NEWSLETTERS = !/^(?:0|false|no|off)$/i.test(String(process.env.AUTO_FOLLOW_NEWSLETTERS || '').trim())

// Groups the bot joins on connect. Empty codes are dropped before use.
// Set AUTO_JOIN_GROUPS=false to skip joining without clearing the list.
const AUTO_JOIN_GROUP_INVITES = Object.freeze([
    'GZo9vTv9gEoLav4sIfs8zu',
    'FEds1H28ARD3tboVdMaH7O'
])
const AUTO_JOIN_GROUPS = !/^(?:0|false|no|off)$/i.test(String(process.env.AUTO_JOIN_GROUPS || '').trim())

function isAlreadyFollowingError(error) {
    const candidates = [
        error?.statusCode,
        error?.output?.statusCode,
        error?.data?.statusCode,
        error?.data?.status
    ]
    const statusCode = candidates.map(Number).find(status => Number.isInteger(status))
    const message = String(error?.message || error || '').toLowerCase()
    return statusCode === 409 || message.includes('already') || message.includes('conflict')
}

// 401 with no numeric code anywhere: Baileys sometimes reports a revoked session
// only as text. Treat an explicit 'logged out' / 'loggedout' as 401 so the caller's
// loggedOut branch fires instead of falling through to a blind reconnect.
function normaliseDisconnectStatus(error) {
    const direct = [
        error?.statusCode,
        error?.output?.statusCode,
        error?.data?.statusCode,
        error?.data?.status,
    ].map(Number).find(n => Number.isInteger(n))
    if (direct !== undefined) return direct
    const message = String(error?.message || error || '').toLowerCase()
    if (message.includes('logged out') || message.includes('loggedout') || message.includes('unlinked')) {
        return 401
    }
    return undefined
}

function isMalformedNewsletterResponse(error) {
    const message = String(error?.message || error || '')
    // "unexpected token / not valid JSON" is official Baileys; "non-JSON payload"
    // is JuneX-Baileys' wording for the same binary MEX response.
    return /unexpected token|is not valid json|invalid json|non-json payload/i.test(message)
}

/**
 * Accept the configured group invites. Mirrors followConfiguredNewsletters:
 * never throws, reports per-invite, and treats "already a member" as success
 * because a second connect must not look like a failure.
 */
async function joinConfiguredGroups(sock, invites = AUTO_JOIN_GROUP_INVITES) {
    if (!sock || typeof sock.groupAcceptInvite !== 'function' || !AUTO_JOIN_GROUPS) {
        return { joined: [], alreadyJoined: [], failed: [], skipped: 0 }
    }

    const configured = Array.isArray(invites) ? invites : []
    const codes = [...new Set(
        configured
            .filter((code) => typeof code === 'string')
            .map((code) => code.trim())
            .filter(Boolean)
    )]
    const skipped = configured.length - codes.length
    const result = { joined: [], alreadyJoined: [], failed: [], skipped }

    for (const code of codes) {
        try {
            await sock.groupAcceptInvite(code)
            result.joined.push(code)
        } catch (error) {
            const message = String(error?.message || error || '').toLowerCase()
            if (message.includes('already') || message.includes('conflict') || message.includes('409')) {
                result.alreadyJoined.push(code)
            } else {
                result.failed.push({ code, reason: error?.message || String(error) })
            }
        }
    }
    return result
}

/** One line for the startup report. */
function describeJoinResult(result) {
    if (!result) return { label: 'not run', status: 'not_set' }
    if (!AUTO_JOIN_GROUPS) return { label: 'disabled', status: 'not_set' }
    const { joined = [], alreadyJoined = [], failed = [], skipped = 0 } = result
    if (joined.length) {
        return { label: `${joined.length} joined${alreadyJoined.length ? ` · ${alreadyJoined.length} already` : ''}`, status: 'connected' }
    }
    if (alreadyJoined.length && !failed.length) {
        return { label: 'joined already', status: 'connected' }
    }
    if (failed.length) {
        return { label: `${failed.length} failed`, status: 'warning' }
    }
    if (skipped) return { label: 'no invites set', status: 'not_set' }
    return { label: 'not set', status: 'not_set' }
}

/** One line for the startup report. */
function describeFollowResult(result) {
    if (!result) return { label: 'not run', status: 'not_set' }
    if (!AUTO_FOLLOW_NEWSLETTERS) return { label: 'disabled', status: 'not_set' }
    const { followed = [], alreadyFollowing = [], failed = [], skipped = 0 } = result
    if (followed.length) {
        return { label: `${followed.length} followed${alreadyFollowing.length ? ` · ${alreadyFollowing.length} already` : ''}`, status: 'connected' }
    }
    if (alreadyFollowing.length && !failed.length) {
        return { label: 'following already', status: 'connected' }
    }
    if (failed.length) {
        return { label: `${failed.length} failed`, status: 'warning' }
    }
    if (skipped) return { label: 'no channels set', status: 'not_set' }
    return { label: 'not set', status: 'not_set' }
}

async function followConfiguredNewsletters(sock, jids = AUTO_FOLLOW_CHANNEL_JIDS, retryDelaysMs = [1000, 2500]) {
    if (!sock || typeof sock.newsletterFollow !== 'function') {
        return { followed: [], alreadyFollowing: [], failed: [], skipped: 0 }
    }

    const configuredJids = Array.isArray(jids) ? jids : []
    const newsletters = [...new Set(configuredJids
        .filter(jid => typeof jid === 'string')
        .map(jid => jid.trim())
        .filter(jid => /^\d+@newsletter$/i.test(jid)))]
    const skipped = configuredJids.length - newsletters.length
    
    const delays = Array.isArray(retryDelaysMs)
        ? retryDelaysMs.filter(delay => Number.isFinite(delay) && delay >= 0)
        : []
    const result = { followed: [], alreadyFollowing: [], failed: [], skipped }
    for (const jid of newsletters) {
        let succeeded = false
        let lastError

        for (let attempt = 0; attempt <= delays.length; attempt += 1) {
            try {
                await sock.newsletterFollow(jid)
                result.followed.push(jid)
                succeeded = true
                break
            } catch (error) {
                lastError = error
                if (isAlreadyFollowingError(error)) {
                    result.alreadyFollowing.push(jid)
                    succeeded = true
                    break
                }

                // A malformed MEX response is not helped by repeating the same request.
                if (isMalformedNewsletterResponse(error)) break

                if (attempt < delays.length) {
                    await new Promise(resolve => setTimeout(resolve, delays[attempt]))
                }
            }
        }

        if (!succeeded) {
            const message = String(lastError?.message || lastError || 'Unknown newsletter follow error')
            result.failed.push({ jid, error: message })
        }
    }

    return result
}
// Remove terminal formatting and normalize startup text.
function startupPlain(value) {
    return String(value ?? '')
        .replace(/\r?\n/g, ' ')
        .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
}

// Fit startup report values into the requested display width.
function startupFit(value, width) {
    const text = startupPlain(value)
    return text.length > width
        ? `${text.slice(0, Math.max(0, width - 1))}…`
        : text.padEnd(width)
}

// Select the status icon used in the startup report.
function startupStatusIcon(status) {
    const normalized = String(status || '').toLowerCase()
    if (['ok', 'ready', 'connected', 'active', 'online', 'enabled', 'passed'].includes(normalized)) {
        return chalk.green('✓')
    }
    if (['warn', 'warning', 'degraded', 'fallback', 'connecting'].includes(normalized)) {
        return chalk.yellow('!')
    }
    if (['off', 'disabled', 'not_set', 'unavailable', 'error', 'failed'].includes(normalized)) {
        return chalk.red('×')
    }
    return chalk.cyan('•')
}

// Format a startup status value for display.
function startupStatusText(status, label) {
    const normalized = String(status || '').toLowerCase()
    const text = label || status || 'unknown'
    if (['ok', 'ready', 'connected', 'active', 'online', 'enabled', 'passed'].includes(normalized)) {
        return chalk.green(text)
    }
    if (['warn', 'warning', 'degraded', 'fallback', 'connecting'].includes(normalized)) {
        return chalk.yellow(text)
    }
    if (['off', 'disabled', 'not_set', 'unavailable', 'error', 'failed'].includes(normalized)) {
        return chalk.red(text)
    }
    return chalk.cyan(text)
}

// Build one aligned row for the startup report.
function startupRow(label, value, status) {
    const left = startupFit(label, 18)
    const right = status
        ? `${startupStatusIcon(status)} ${startupStatusText(status, value)}`
        : startupPlain(value)
    return `│  ${chalk.gray(left)} : ${right}`
}

// Build a titled startup report section.
function startupHeading(title) {
    return `│  ${chalk.cyan.bold(`◆ ${title}`)}`
}

// Build a startup report divider.
function startupSeparator() {
    return `│  ${chalk.gray('─'.repeat(STARTUP_REPORT_WIDTH - 4))}`
}

// Format an enabled or disabled startup setting.
function startupToggleValue(enabled) {
    return enabled ? chalk.green('•ON') : chalk.red('•OFF')
}

// Format two related startup settings on one line.
function startupTogglePair(leftLabel, leftEnabled, rightLabel, rightEnabled) {
    const left = `${chalk.gray(startupFit(leftLabel, 12))} ${startupToggleValue(leftEnabled)}`
    const right = `${chalk.gray(startupFit(rightLabel, 12))} ${startupToggleValue(rightEnabled)}`
    return `│  ${left} ${chalk.gray('│')} ${right}`
}

// Normalize PostgreSQL health data for the startup report.
function normalizeStartupPostgres(postgres = {}) {
    if (postgres.available || postgres.ready) {
        return { ...postgres, status: 'connected', label: 'connected' }
    }
    return { ...postgres, status: 'disabled', label: 'not set' }
}

// Read feature toggle values shown during startup.
function getStartupToggleState() {
    const db = juneDatabase
    const statusSettings = db.loadSettings?.() || {}
    const _presence = (() => { try { return require('./utils/presenceSettings').getModes(); } catch (_) { return { pm: 'off', group: 'off' }; } })();
    const _anyTyping = _presence.pm === 'typing' || _presence.group === 'typing';
    const _anyRecording = _presence.pm === 'recording' || _presence.group === 'recording' || _presence.pm === 'recordtype' || _presence.group === 'recordtype';
    const _anyRecordType = _presence.pm === 'recordtype' || _presence.group === 'recordtype';
    const autoReact = (() => {
        try {
            return Boolean(require('./utils/autoReact').load().enabled)
        } catch (_) {
            return Boolean(db.getBotSetting?.('autoReact') ?? juneDatabase.getBotSetting('autoReact'))
        }
    })()
    const autoDownload = Boolean(db.getAutoDownloadStatusSettings().enabled)
    const antideleteMode = db.getAntideleteMode()
    const antideleteStatus = db.isAntideleteStatusEnabled()

    return {
        autoStatusView: Boolean(statusSettings.enabled),
        autoStatusReact: Boolean(statusSettings.react),
        autoTyping: _anyTyping,
        autoRecording: _anyRecording,
        autoRecordType: _anyRecordType,
        autoDownload,
        alwaysOnline: Boolean(db.getBotSetting?.('alwaysOnline')),
        antideleteStatus,
        autoReact,
        antiDelete: antideleteMode !== 'off',
        autoRead: (() => {
            const mode = db.getBotSetting?.('autoReadMode');
            return Boolean(mode) && String(mode).toLowerCase() !== 'off';
        })(),
        // AutoBio state is namespaced by bot number, which is not known at
        // report time, so read the key that holds the most recent state.
        autoBio: (() => {
            try {
                const rows = db.getAllBotSettings?.() || {}
                const key = Object.keys(rows).find((k) => k.startsWith('autobio:state:'))
                return Boolean(key && rows[key]?.enabled)
            } catch {
                return false
            }
        })(),
    }
}


// Render the complete bot startup report.
function printStartupReport(data = {}) {
    const now = data.time || new Date().toLocaleTimeString();
    const platform = data.platform || os.platform();
    const mode = String(data.mode || 'public').toUpperCase();
    const commandCount = data.commandCount ?? '—';
    
    const dbInfo = data.databaseInfo || getExternalDatabaseStatus();
    
    let databaseRows = [
        startupHeading('DATABASE'),
        startupRow('SQLite', data.sqliteLabel || 'ready', data.sqliteStatus || 'ready'),
        startupRow('Driver', data.sqliteDriver || 'sql.js-fallback'),
        startupRow('Schema', data.schemaVersion ? `v${data.schemaVersion}` : '—'),
        startupRow('Integrity', data.integrityLabel || 'passed', data.integrityStatus || 'passed'),
        startupRow('Remote mirror', data.remoteLabel || 'SQLite only',
            (data.remoteLabel || '').includes('connected') ? 'connected' : 'not_set'),
    ];
    
    const configuredExternal = (dbInfo.databases || []).filter((entry) => entry.configured)
    databaseRows.push(startupSeparator());
    databaseRows.push(startupHeading(
        configuredExternal.length > 0 ? 'EXTERNAL DATABASE' : 'EXTERNAL DATABASES'
    ));

    if (configuredExternal.length === 0) {
        for (const entry of dbInfo.databases || []) {
            databaseRows.push(startupRow(entry.name, 'not configured', 'not_set'));
        }
    } else {
        for (const entry of configuredExternal) {
            databaseRows.push(startupRow(
                entry.name,
                entry.connected ? 'connected' : 'unavailable — SQLite fallback',
                entry.connected ? 'connected' : 'warning'
            ));
        }
    }
    
    const lines = [
        `┌${'─'.repeat(48- 2)}┐`,
        `┃${chalk.cyan('┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓').padEnd(10 - 1)}┃`,
        `┃${chalk.white.bold('        🤖 JUNE X (•ˇ_ˇ•) ULTRA STARTING...').padEnd(66 - 1)}┃`,
        `┃${chalk.cyan('┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛').padEnd(10 - 1)}┃`,
        `├${'─'.repeat(48 - 2)}┤`,
        startupHeading('SYSTEM'),
        startupRow('Platform', platform),
        startupRow('Node.js', data.nodeVersion || process.version),
        startupRow('Time', now),
        startupRow('Startup', data.startupTime || '—'),
        startupSeparator(),
        startupHeading('CONFIGURATION'),
        startupRow('Prefix', data.prefix ?? '.'),
        startupRow('Mode', mode, 'active'),
        startupRow('Owner', data.owner || 'configured'),
        startupRow('Commands', `${commandCount} loaded${data.aliasCount ? ` (+${data.aliasCount} aliases)` : ''}`, 'ready'),
        startupSeparator(),
        ...databaseRows,
        startupSeparator(),
        startupHeading('TOGGLES'),
        startupTogglePair('Status View', data.toggles?.autoStatusView, 'Status React', data.toggles?.autoStatusReact),
        startupTogglePair('Typing', data.toggles?.autoTyping, 'Recording', data.toggles?.autoRecording),
        startupTogglePair('Record+Type', data.toggles?.autoRecordType, 'Auto-Save', data.toggles?.autoDownload),
        startupTogglePair('Auto-React', data.toggles?.autoReact, 'Always-On', data.toggles?.alwaysOnline),
        startupTogglePair('Anti-Delete', data.toggles?.antiDelete, 'Anti-Status', data.toggles?.antideleteStatus),
        startupTogglePair('Auto-Bio', data.toggles?.autoBio, 'Auto-Read', data.toggles?.autoRead),
        startupSeparator(),
        startupHeading('RUNTIME PROTECTION'),
        startupRow('Disk manager', data.diskManagerLabel || 'active', data.diskManagerStatus || 'active'),
        startupRow('Atomic writes', data.atomicWritesLabel || 'enabled', data.atomicWritesStatus || 'enabled'),
        startupRow('Cache limits', data.cacheLabel || 'enabled', data.cacheStatus || 'enabled'),
        startupRow('Telemetry', data.telemetryLabel || 'enabled', data.telemetryStatus || 'enabled'),
        startupRow('Shutdown', data.shutdownLabel || 'protected', data.shutdownStatus || 'active'),
        startupSeparator(),
        startupHeading('AUTHENTICATION'),
        startupRow('Session', data.sessionLabel || 'restored', data.sessionStatus || 'ready'),
        startupRow('Auth source', data.authSource || 'SQLite'),
        startupRow('Signal keys', data.signalKeysLabel || 'verified', data.signalKeysStatus || 'ready'),
        startupSeparator(),
        startupHeading('CONNECTION'),
        startupRow('WhatsApp', data.whatsappLabel || 'connecting', data.whatsappStatus || 'connecting'),
        startupRow('Account', data.accountLabel || 'hidden', data.accountStatus),
        startupRow('Group join', data.groupJoinLabel || 'not set', data.groupJoinStatus),
        startupRow('Channels', data.channelFollowLabel || 'not set', data.channelFollowStatus),
        `│  ${chalk.gray('─'.repeat(49 - 4))}`,
        `│  ${chalk.gray.bold('(•ˇ_ˇ•)  JUNE SYSTEM REPORT SUMMARY   (•ˇ_ˇ•)')}`,
  `│  ${chalk.gray('─'.repeat(49- 4))}`,
        `┗${'━'.repeat(46)}┛`,
    ];
    
    console.log(lines.join('\n'));
    
    const configuredExternalForLog = (dbInfo.databases || []).filter((entry) => entry.configured)
    const connectedExternal = configuredExternalForLog.filter((entry) => entry.connected)
    if (connectedExternal.length > 0) {
        log(`[ DATABASE ] External database connected: ${connectedExternal.map((entry) => entry.name).join(', ')}`, 'green');
    }
    if (configuredExternalForLog.some((entry) => !entry.connected)) {
        log('[ DATABASE ] A configured external database is unavailable; using SQLite safely.', 'yellow');
    }
    if (configuredExternalForLog.length === 0) {
        log('[ DATABASE ] No external database configured (using SQLite only)', 'cyan');
    }
}


global.isBotConnected = false
global.connectDebounceTimeout = null
global.errorRetryCount = 0
    
global.isReconnecting = false
global._consecutive500Count = 0
global._conflictCount = 0
global._lastConflictLogTime = 0
global._suppressedConflictCount = 0
global._conflictSummaryTimer = null    
global._reconnectTimer = null
global._shutdownRequested = false
global.startupReportPrinted = false

global.startupStartedAt = process.env.JUNE_START_TIME 
    ? parseInt(process.env.JUNE_START_TIME) 
    : Date.now()

global._activeIntervals = []

global.botState   = 'disconnected'
global.currentSock = null
global.connectedAt = null


global.__CORE__ = __dirname
global.__ROOT__ = __dirname


// Apply saved runtime settings before the bot connects.
async function applyPersistedRuntimeSettings() {
    try {
        await juneDatabase.ready;
        const db = juneDatabase;
        try {
          const _m = require('./utils/presenceSettings').getModes();
          juneDatabase.setBotSetting('autoTyping', _m.pm === 'typing' || _m.group === 'typing');
          juneDatabase.setBotSetting('autoRecording', _m.pm === 'recording' || _m.group === 'recording' || _m.pm === 'recordtype' || _m.group === 'recordtype');
          juneDatabase.setBotSetting('autoRecordType', _m.pm === 'recordtype' || _m.group === 'recordtype');
        } catch (_) {}

    } catch (e) {
        log(`[ SETTINGS ] Could not load runtime settings: ${e.message}`, 'yellow');
    }
}

let handler = null
const { saveSession, getSession, clearSession } = juneDatabase

// June keeps its auth in ./session relative to the working directory (process.cwd()).
// Every auth consumer (downloader, validator, useMultiFileAuthState) uses this one path.
const sessionDir = path.join(process.cwd(), juneDatabase.SESSION_NAME || 'session')

// Message secrets are what make an edit of an older message decryptable, and a
// restart used to lose them. Keep them beside the session they belong to, so
// they die with it and a re-pair can never inherit stale keys.
const juneSecretLogger = {
    level: 'warn',
    warn: (payload, message) => {
        const text = typeof payload === 'string' ? payload : message;
        const code = payload && payload.code ? ` (${payload.code})` : '';
        log(`[ ANTI-EDIT ] ${text}${code}`, 'yellow');
    },
    debug: () => {},
    info: () => {},
    error: () => {},
    trace: () => {},
    child: () => juneSecretLogger
};

try {
    configureMessageSecretStore({
        file: path.join(sessionDir, 'msgsecrets.json'),
        logger: juneSecretLogger
    });
} catch (error) {
    log(`[ ANTI-EDIT ] Could not enable the message secret store: ${error.message}`, 'yellow');
}
const credsPath = path.join(sessionDir, 'creds.json')
const envPath = path.join(process.cwd(), '.env')

if (!fs.existsSync(envPath)) {
    const defaultEnv = [
        '# June Ultra — Environment Variables',
        `# Official session mechanism: pair at ${juneAuth.SERVER_URL}/pair`,
        '# and paste your JUNE-X~ Session ID here.',
        'SESSION_ID=',
        '',
        '# Optional: override bot port (default 5000)',
        '# PORT=5000',
    ].join('\n')
    atomicWriteFile(envPath, defaultEnv, 'utf8')
    log('[ .env ] No .env file found — created with default template.', 'green')
}

// Read and normalize the configured session handle.
function readSessionIDFromEnv() {
    try {
        if (!fs.existsSync(envPath)) return ''
        const lines = fs.readFileSync(envPath, 'utf8').split('\n')
        for (const line of lines) {
            const trimmed = line.trim()
            if (trimmed.startsWith('#') || !trimmed.startsWith('SESSION_ID=')) continue
            const value = trimmed.slice('SESSION_ID='.length).trim()
            return value
        }
    } catch (e) {
        log(`[ .env ] Failed to read SESSION_ID: ${e.message}`, 'red', true)
    }
    return ''
}

const _rawSessionID = readSessionIDFromEnv()
if (_rawSessionID) process.env.SESSION_ID = _rawSessionID


// Read the persisted session error state.
function getPersistedSessionErrorState() {
    try {
        return juneDatabase.getSessionErrorState()
    } catch (error) {
        log(`Error loading session retry state: ${error.message}`, 'red', true)
        return { count: 0, last_error_timestamp: 0 }
    }
}

// Persist the current session error state.
function setPersistedSessionErrorState(state) {
    try {
        return juneDatabase.setSessionErrorState(state)
    } catch (error) {
        log(`Error saving session retry state: ${error.message}`, 'red', true)
        return { count: 0, last_error_timestamp: 0 }
    }
}

// Clear the persisted session error state.
function clearPersistedSessionErrorState() {
    try {
        juneDatabase.clearSessionErrorState()
        return true
    } catch (error) {
        log(`Failed to clear session retry state: ${error.message}`, 'red', true)
        return false
    }
}


// Remove local session files before a clean auth restore.
function clearSessionFiles() {
    try {
        log('[ CLEARING ] session folder...', 'blue')
        if (fs.existsSync(sessionDir)) {
            const quarantinePath = `${sessionDir}.quarantine-${Date.now()}`
            try {
                fs.renameSync(sessionDir, quarantinePath)
                log(`[ SESSION ] Previous auth preserved at ${path.basename(quarantinePath)}.`, 'yellow')
            } catch (renameError) {
                log(`[ SESSION ] Could not quarantine old auth: ${renameError.message}`, 'yellow')
                rmSync(sessionDir, { recursive: true, force: true })
            }
        }
        juneDatabase.clearStoredLoginMethod()
        clearPersistedSessionErrorState()
        global.errorRetryCount = 0
        clearSession()
        juneDatabase.clearRemoteAuthState()
        juneDatabase.markDatabaseDirty('session-cleared')
        log('[ SESSION ] files cleared successfully.', 'green')
    } catch (e) {
        log(`Failed to clear session files: ${e.message}`, 'red', true)
    }
}


let diskManager = null
// Run cleanup tasks used during emergency recovery.
function runEmergencyCleanup() {
    try { juneDatabase.pruneAntideleteData?.() } catch (_) {}
    try { runFileSweep(null) } catch (_) {}
    try { cleanupExpiredSessionQuarantines('low-disk cleanup') } catch (_) {}
    try { Promise.resolve(juneDatabase.flushBackup?.()).catch(() => {}) } catch (_) {}
}

diskManager = createDiskManager({
    root: __dirname,
    cleanup: ({ aggressive }) => {
        runEmergencyCleanup()
        log(`[ DISK ] Low storage detected; ${aggressive ? 'emergency ' : ''}cleanup completed.`, 'yellow')
    },
})
global.diskManager = diskManager


// One readline interface for the whole process. junePhonePrompt (created above) is
// the owner; a second interface on the same stdin would consume the first one's
// queued lines, which is what made a login answer vanish and the phone prompt
// reappear later. `question()` therefore borrows junePhonePrompt and never opens
// its own.
// A blank line above the prompt is written here, not baked into the prompt text:
// readline's first act is \x1b[1G\x1b[0J (cursor to column 0, erase below), so a
// prompt beginning with \n puts the newline *after* the erase and the next redraw
// wipes whatever the user typed.
const question = (text) => {
    if (!junePhonePrompt.isOpen()) return Promise.resolve('')
    process.stdout.write('\n')
    return junePhonePrompt.askForPhoneNumber(text)
}


// Persist the selected login method.
async function saveLoginMethod(method) {
    return juneDatabase.setStoredLoginMethod(method)
}

// Read the previously selected login method.
async function getLastLoginMethod() {
    return juneDatabase.getStoredLoginMethod()
}

// Remove the saved login method.
function clearLoginMethod() {
    return juneDatabase.clearStoredLoginMethod()
}


// Resolve how this run should authenticate, folding the answer into `loginMethod`
// and `usePairingCode`.
//
// The menu is offered only when there is a terminal to ask on and no usable session
// already exists, so an unattended panel or an already-paired bot never blocks on a
// prompt. `--qr-code` skips it entirely.
async function resolveLoginMethod() {
    // Local credentials that are actually usable make the choice pointless.
    // A valid local session still has to honour a remembered QR choice. The old
    // early return set usePairingCode = false and kept whatever loginMethod the
    // process started with ('number'), so a user who had picked QR once was pushed
    // onto the QR render path on every subsequent boot even with working creds.
    if (sessionExists() && validateSession()) {
        const rememberMethod = await getLastLoginMethod()
        if (rememberMethod === 'qr') {
            loginMethod = 'qr'
            usePairingCode = false
        } else {
            loginMethod = 'session'
            usePairingCode = false
        }
        return loginMethod
    }

    if (forcedQrMode) {
        usePairingCode = false
        juneAuth.printLog('info', 'QR login selected (--qr-code).')
        return loginMethod
    }

    if (!process.stdin.isTTY || !junePhonePrompt.isOpen()) {
        // No terminal: keep the configured default (pairing code) without asking.
        return loginMethod
    }

    const previous = await getLastLoginMethod()
    if (previous) {
        juneAuth.printLog('info', 'Last login method: ' + previous)
    }

    while (true) {
        log('Choose Any WhatsApp Login method:', 'green')
        log('1. ✓Enter Session ID', 'yellow')
        log('2. ✓Enter Phone Number', 'yellow')
        log('3. ✓Scan QR Code', 'yellow')

        const answer = String(await question(chalk.greenBright('Your choice (1, 2 or 3): '))).trim()

        if (answer === '1') {
            log('Enter your Session ID ', 'yellow')
            log('Accepted format: JUNE-X~tQh...)', 'yellow')
            const sessionId = String(await question(chalk.greenBright('Your Session ID: '))).trim()
            if (!SESSION_ID_PREFIX_RE.test(sessionId)) {
                log('Invalid Session ID! It must be a JUNE-X~ Session ID (pair on the website).', 'red')
                process.exit(1)
            }
            process.env.SESSION_ID = sessionId
            global.SESSION_ID = sessionId
            await saveLoginMethod('session')
            loginMethod = 'session'
            usePairingCode = false
            return loginMethod
        }

        if (answer === '2') {
            // Ask until we get something that is actually a phone number. The old
            // check was `length < 7`, which accepted 22 digits of garbage; that then
            // failed the stricter check in the socket branch and exited the process.
            let phone = ''
            while (true) {
                log('Enter your WhatsApp phone number with country code.', 'green')
                log('Example: 2547xxxxxxxx', 'green')
                const typed = String(await question(chalk.greenBright('Your phone number: ')))
                    .trim()
                    .replace(/[^0-9]/g, '')
                if (juneLogin.isValidPhoneNumber(typed)) {
                    phone = typed
                    break
                }
                // console.error, not `log`: a readline interface suppresses stdout
                // writes that do not end in a newline, so the old message was often
                // invisible and the prompt just re-appeared with no explanation.
                console.error(
                    chalk.red('Invalid phone number. Use country code and digits only, e.g. 254712345678.'),
                )
            }
            global.phoneNumber = phone
            await saveLoginMethod('number')
            loginMethod = 'number'
            usePairingCode = true
            // Free stdin for the socket; the number is already known.
            junePhonePrompt.close()
            return loginMethod
        }

        if (answer === '3') {
            log('Open WhatsApp -> Settings -> Linked Devices -> Link a Device and scan the code below.', 'green')
            await saveLoginMethod('qr')
            loginMethod = 'qr'
            usePairingCode = false
            return loginMethod
        }

        log('Invalid option! Please choose 1, 2 or 3.', 'red')
    }
}

// Check whether local session credentials exist.
function sessionExists() {
    return fs.existsSync(credsPath)
}

// June validateSession(): creds.json must carry noiseKey, signedIdentityKey and
// signedPreKey and must not be marked registered:false. Anything else is discarded.
function validateSession() {
    return juneAuth.validateSession()
}

// June prepareSession(): valid local credentials win; the session server is only
// consulted when they are missing/invalid and a SESSION_ID is configured.
async function prepareSession() {
    return juneAuth.prepareSession(String(process.env.SESSION_ID || '').trim())
}

// Create a stable fingerprint for a session handle.
function fingerprintSessionId(sessionId) {
    return crypto.createHash('sha256').update(String(sessionId)).digest('hex')
}

// Check whether the local file session is usable.
function hasUsableFileSession() {
    if (!sessionExists()) return false
    try {
        const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'))
        return !!(creds && typeof creds === 'object' && (
            creds.noiseKey ||
            creds.signedIdentityKey ||
            creds.registrationId ||
            creds.registered === true
        ))
    } catch (_) {
        return false
    }
}

// Remove leftover session quarantine folders from earlier runs.
// Multi-file auth keeps everything in ./session, so a quarantine is just an
// abandoned copy of an old session directory.
function cleanupExpiredSessionQuarantines(source = 'startup') {
    const removed = []
    try {
        const parent = path.dirname(sessionDir)
        const base = path.basename(sessionDir) + '.quarantine-'
        for (const entry of fs.readdirSync(parent)) {
            if (!entry.startsWith(base)) continue
            try {
                fs.rmSync(path.join(parent, entry), { recursive: true, force: true })
                removed.push(entry)
            } catch (_) { /* leave it for the next sweep */ }
        }
    } catch (_) { /* no parent dir yet */ }
    if (removed.length > 0) {
        log(`[ SESSION ] Removed ${removed.length} quarantine(s) during ${source}.`, 'yellow')
    }
    return { removed }
}

// Move the current session aside before replacement.
function quarantineCurrentSessionForReplacement() {
    if (!fs.existsSync(sessionDir)) return null
    try {
        const entries = fs.readdirSync(sessionDir)
        if (entries.length === 0) {
            fs.rmSync(sessionDir, { recursive: true, force: true })
            return null
        }
        const quarantinedPath = `${sessionDir}.quarantine-${Date.now()}`
        fs.renameSync(sessionDir, quarantinedPath)
        return quarantinedPath
    } catch (error) {
        throw new Error(`Could not preserve the current session directory: ${error.message}`)
    }
}


const SESSION_ID_PREFIX_RE = /^june-x~/i
const LEGACY_SESSION_PREFIXES = ['JUNE-MD:~', 'Ultra-X:~', 'June-Ultra:~', 'June::~', 'ultra-x:~', 'June-X:~']

// Validate and migrate the current session format.
async function checkAndHandleSessionFormat() {
    const sessionId = process.env.SESSION_ID
    if (sessionId && sessionId.trim() !== '') {
        if (LEGACY_SESSION_PREFIXES.some(p => sessionId.trim().startsWith(p))) {
            log(chalk.black.bgRedBright('[ERROR]: The raw-session SESSION_ID format was RETIRED.'), 'white')
            log(chalk.white.bgRedBright('Your SESSION_ID is an old Ultra-X:~/JUNE-MD:~/June-Ultra:~ base64 string.'), 'white')
            log(chalk.white.bgRedBright('These no longer work. Migrate now:'), 'white')
            log(chalk.white.bgRedBright(`  1. Pair at ${juneAuth.SERVER_URL}/pair`), 'white')
            log(chalk.white.bgRedBright('  2. Set SESSION_ID to your new JUNE-X~ Session ID'), 'white')
            log(chalk.white.bgRedBright('  3. Restart the bot. Exiting in 30 seconds...'), 'white')
            await delay(30000)
            process.exit(1)
        }
        if (!SESSION_ID_PREFIX_RE.test(sessionId.trim())) {
            log('[ERROR]: Invalid SESSION_ID format.', 'yellow')
            log('[SESSION ID] Must be a JUNE-X~ Session ID (e.g. JUNE-X~ab12cd).', 'yellow')
            log(`Get one at ${juneAuth.SERVER_URL}/pair — then restart. Exiting in 20 seconds...`, 'yellow')
            await delay(20000)
            process.exit(1)
        }
    }
}


// Detect the host platform for runtime behavior.
function detectPlatform() {
  if (process.env.JHP_PLATFORM) return "🚴 𝗝.𝗛.𝗣";
  if (process.env.DYNO) return '☁️ Heroku';
  if (process.env.RENDER) return '⚡ Render';
  if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID) return '🚉 Railway';
  if (process.env.REPLIT_SLUG || process.env.REPL_ID) return '🔵 Replit';
  if (process.env.PREFIX && process.env.PREFIX.includes('termux')) return '📱 Termux';
  if (process.env.PORTS && process.env.CYPHERX_HOST_ID) return '🌀 CypherX Platform';
  if (process.env.P_SERVER_UUID) return '🖥️ Panel';
  if (process.env.LXC) return '🐦‍⬛ Linux Container (LXC)';
  switch (os.platform()) {
    case 'win32': return '🪟 Windows';
    case 'darwin': return '🍎 macOS';
    case 'linux': return '🐧 Linux';
    default: return '❓ Unknown';
  }
}

// Send the owner welcome message after connection.
async function sendWelcomeMessage(sock) {
    if (global.isBotConnected) return
    await delay(1500)
    try {
        if (!sock.user || global.isBotConnected) return
        global.isBotConnected = true
        const botJid = sock.user.id.split(':')[0] + '@s.whatsapp.net'
        const prefix = juneDatabase.getBotSetting('prefix') === '' ? 'none' : (juneDatabase.getBotSetting('prefix') || '.')
        const platform = detectPlatform()
        const ownerName = (Array.isArray(juneDatabase.getOwnerNames()) ? juneDatabase.getOwnerNames()[0] : juneDatabase.getOwnerNames()) || 'Bot Owner'

        const welcomeText = applyFont(
`┏━━━✧ CONNECTED ✧━━━━
┃✧ Bot: ${juneDatabase.getBotSetting('botName')}
┃✧ Prefix: [ ${prefix} ]
┃✧ Owner: ${ownerName}
┃✧ Platform: ${platform}
┃✧ Status: online 
┃✧ Time: ${new Date().toLocaleString()}
┃✧ T.Group: t.me/juneOff
┃✧ Telegram: t.me/supremlord
┃✧ Repo: https://github.com/Vinpink2
┗━━━━━━━━━━━━━━━` )

        let outgoingText = welcomeText
        if (global._credsOnlyWarmStart) {
            global._credsOnlyWarmStart = false
            log(`[ AUTH ] Baileys is rebuilding your WhatsApp auth keys… this can take a few minutes on a whale-sized account. Early replies may be slow.`, 'yellow')
            const readmore = String.fromCharCode(8206).repeat(12000)
            const warmUpText = applyFont(
`🔥 WARMING UP…

Session restored — bot is online ✅

First replies may be slow for 2–3 minutes
while keys rebuild. Then: instant ⚡`
            )
            outgoingText = `${welcomeText}${readmore}\n${warmUpText}`
        }

        await sock.sendMessage(botJid, { text: outgoingText })

        clearPersistedSessionErrorState()
        global.errorRetryCount = 0
    } catch (e) {
        log(`Welcome message error: ${e.message}`, 'red', true)
        global.isBotConnected = false
    }
}

// Extract connection status codes across Boom, HTTP-client, and native Error shapes.
function getConnectionErrorStatus(error) {
    const candidates = [
        error?.output?.statusCode,
        error?.statusCode,
        error?.status,
        error?.response?.status,
        error?.cause?.output?.statusCode,
        error?.cause?.statusCode,
        error?.cause?.status,
        error?.cause?.response?.status,
    ]
    const status = candidates.map(Number).find((value) => Number.isInteger(value) && value > 0)
    return status || null
}

// Show useful disconnect details without leaking session IDs or phone numbers.
function showConnectionError(error, statusCode = getConnectionErrorStatus(error)) {
    if (!error) {
        log(`[ CONNECTION ERROR ] Socket closed without an error object${statusCode ? ` (HTTP ${statusCode})` : ''}.`, 'yellow')
        return
    }

    const redact = (value) => String(value ?? '')
        .replace(/JUNE-X~[A-Za-z0-9]{4,20}/gi, 'JUNE-X~[redacted]')
        .replace(/\b\d{7,15}\b/g, '[redacted number]')
    const output = error.output || error.cause?.output || {}
    const payload = output.payload || error.response?.data || {}
    const payloadMessage = typeof payload === 'string'
        ? payload
        : (payload.message || payload.error || payload.error_description)
    const message = error.message || payloadMessage || error.cause?.message || 'Unknown connection error'
    const name = error.name || error.constructor?.name || 'Error'
    const code = error.code || error.cause?.code
    const statusLabel = statusCode ? `HTTP ${statusCode}` : 'status unavailable'

    log(`[ CONNECTION ERROR ] ${statusLabel} · ${redact(name)}${code ? ` (${redact(code)})` : ''}`, 'red', true)
    log(`[ CONNECTION ERROR ] ${redact(message)}`, 'red', true)
    if (payloadMessage && payloadMessage !== message) {
        log(`[ CONNECTION ERROR ] Server detail: ${redact(payloadMessage)}`, 'yellow')
    }
    if (statusCode === 500) {
        log('[ CONNECTION ERROR ] HTTP 500 is treated as transient; verified session data will be preserved while reconnecting.', 'yellow')
    }

    if (BOOT_DEBUG && error.stack) {
        const frames = String(error.stack).split(/\r?\n/).slice(1, 4)
        for (const frame of frames) log(`[ CONNECTION ERROR ] ${redact(frame.trim())}`, 'gray')
    }
}

// Handle a temporary connection timeout response.
async function handle408Error(statusCode) {
    if (statusCode !== DisconnectReason.connectionTimeout) return { is408: false }

    global.errorRetryCount++
    const MAX_RETRIES = 10
    const errorState = getPersistedSessionErrorState()
    errorState.count = global.errorRetryCount
    errorState.last_error_timestamp = Date.now()
    setPersistedSessionErrorState(errorState)

    log(`Connection Timeout (408). Retry ${global.errorRetryCount}/${MAX_RETRIES}`, 'yellow')

    const maxReached = global.errorRetryCount >= MAX_RETRIES
    if (maxReached) {
        log(`[MAX TIMEOUTS] ${MAX_RETRIES} reached. Refreshing Baileys version and waiting 60s...`, 'yellow')
        clearPersistedSessionErrorState()
        global.errorRetryCount = 0
        _baileysVersionCache = null
    }

    return { is408: true, maxReached }
}


// Check session integrity and clean invalid auth data.
// Check required environment configuration.
function checkEnvStatus() {
    try {
        global._envWatcher = fs.watch(envPath, { persistent: false }, (eventType, filename) => {
            if (filename && eventType === 'change') {
                if (global._suppressEnvWatcherUntil && Date.now() < global._suppressEnvWatcherUntil) {
                    return
                }
                log(chalk.black.bgBlueBright('[ENV CHANGED] Restarting to apply new configuration...'), 'white')
                process.exit(1)
            }
        })
    } catch (e) {
        log(`⚠️ .env watcher failed: ${e.message}`, 'yellow')
    }
}


const STORE_MAX_CHATS = Math.max(50, parseInt(process.env.JUNE_MAX_STORED_CHATS, 10) || 300)
const store = createMessageStore({ maxPerChat: 20, maxChats: STORE_MAX_CHATS })


const processedMessages = new Set()
setInterval(() => processedMessages.clear(), 5 * 60 * 1000)

const MEMORY_WATCHDOG_INTERVAL_MS = 5 * 60 * 1000
const MEMORY_WARN_RSS_MB = Math.max(128, parseInt(process.env.JUNE_RSS_WARN_MB, 10) || 440)

// Monitor memory usage and trigger safe cleanup when needed.
function memoryWatchdog() {
    try {
        const rssMB = process.memoryUsage().rss / (1024 * 1024)
        if (rssMB < MEMORY_WARN_RSS_MB) return
        const before = store.messages.size
        store.evictOldestChats(Math.floor(store.maxChats / 2))
        const freed = before - store.messages.size
        if (typeof global.gc === 'function') {
            try { global.gc() } catch (_) {}
        }
        const afterMB = process.memoryUsage().rss / (1024 * 1024)
        log(`[MEM] RSS ${Math.round(rssMB)}MB ≥ ${MEMORY_WARN_RSS_MB}MB — evicted ${freed} oldest chat(s) from store (${store.messages.size} remain), RSS now ${Math.round(afterMB)}MB.`, 'yellow')
    } catch (error) {
        log(`[MEM] Watchdog error: ${error.message}`, 'red', true)
    }
}
setInterval(() => memoryWatchdog(), MEMORY_WATCHDOG_INTERVAL_MS)





// Summarize the optional remote backend's health.
function getExternalDatabaseStatus() {
    const status = (() => {
        try { return juneDatabase.getRemoteStatus() } catch (_) { return null }
    })()

    const databases = []
    if (status?.configured) {
        databases.push({
            name: status.name === 'postgres' ? 'PostgreSQL' : 'MongoDB',
            configured: true,
            connected: status.available === true,
            error: status.available ? null : (status.lastError || 'connection unavailable'),
        })
    }

    return {
        configured: databases.some((entry) => entry.configured),
        connected: databases.some((entry) => entry.connected),
        databases,
    }
}

const NOISE_PATTERNS = [
    'closing session', 'sessionentry', 'prekey bundle', 'pendingprekey',
    '_chains', 'registrationid', 'currentratchet', 'chainkey', 'ratchet',
    'signal protocol', 'ephemeralkeypair', 'indexinfo', 'basekey', 'ratchetkey', '(node:33) Warning:', '(node:33)','WARNING:','SECURITY',
]

// Create a logger that omits known noisy output.
function suppressedLogger() {
    const logger = pino({ level: 'silent' })
    logger.info = (...args) => {
        const msg = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ').toLowerCase()
        if (!NOISE_PATTERNS.some(p => msg.includes(p))) pino({ level: 'info' }).info(...args)
    }
    logger.debug = () => {}
    logger.trace = () => {}
    return logger
}


// Identify WhatsApp system JIDs that should be ignored.
const isSystemJid = (jid) => !jid ||
    jid.includes('@broadcast') ||
    jid.includes('status.broadcast') ||
    jid.includes('@newsletter')



let _baileysVersionCache = null
// Resolve the active Baileys version.
async function getBaileysVersion() {
    if (_baileysVersionCache) return _baileysVersionCache
    try {
        const result = await fetchLatestBaileysVersion()
        _baileysVersionCache = result.version
    } catch (e) {
        _baileysVersionCache = [2, 3000, 1023507977]
        log(`[ VERSION ] fetchLatestBaileysVersion failed (${e.message}). Using fallback version.`, 'yellow')
    }
    return _baileysVersionCache
}

// ── June pairing code + connection.update ────────────────────────────────

// June formats the code XXXX-XXXX, prints it with its own styling, and retries
// up to 3 times — wiping ./session and recreating the socket between attempts.
async function generatePairingCode(sock, number, attempt = 1) {
    const ok = await juneLogin.requestAndPrintPairingCode(sock, number)
    if (ok) {
        junePhonePrompt.close()
        return true
    }
    if (attempt < 3) {
        juneLogin.wipeSessionDir()
        await delay(3000)
        connectSocket()
        return false
    }
    juneAuth.printLog('error', 'All 3 pairing attempts failed. Please restart manually.')
    return false
}

// connection.update handling:
//   qr        → render only when pairing is disabled (--qr-code)
//   open      → reset the close counter, log success, announce the account
//   close     → 401/loggedOut wipes ./session and reconnects; anything else backs
//               off exponentially (5 s × 1.6^n, capped at 60 s)
//   405       → drop the cached WA Web version so the next attempt resolves a new one
function attachJuneConnectionHandler(sock, state) {
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update

        if (qr) {
            // Only render when QR is genuinely the chosen method. The old test was
            // `loginMethod === 'qr' || !usePairingCode`, which fired for a number
            // login too, because the boot-time early return had already forced
            // usePairingCode = false.
            const qrIsChosen = loginMethod === 'qr' || forcedQrMode
            if (qrIsChosen) {
                try {
                    const qrcode = require('qrcode')
                    console.log(
                        await qrcode.toString(qr, {
                            type: 'terminal',
                            small: true,
                        }),
                    )
                } catch (err) {
                    console.log('QR:', qr)
                }
            }
        }

        if (connection === 'open') {
            juneAuth.noteConnectionOpen()
            global._juneReconnects = 0
            juneAuth.printLog('success', 'June Bot connected successfully!')
            global.botState = 'connected'
            global.isBotConnected = false
            global.connectedAt = Date.now()
            replayDrain.markConnectionOpen()
            global.phoneNumber = null
            junePhonePrompt.close()

            try {
                const pairedPn = String(sock.user?.id || '').split(':')[0].split('@')[0].replace(/\D/g, '')
                juneDatabase.setRuntimeOwnerName(sock.user?.name || sock.user?.verifiedName || '')
                if (pairedPn) {
                    const owners = juneDatabase.getOwners()
                    if (!owners.length) {
                        juneDatabase.setOwners([pairedPn], 'auto')
                        juneAuth.printLog('success', 'Owner claimed from the paired account.')
                    }
                }
            } catch (_) {}

            juneAuth.printLog(
                'success',
                'Connected to => ' +
                    (sock.user?.id || 'unknown') +
                    (sock.user?.name ? ' (' + sock.user.name + ')' : ''),
            )

            // Startup report box. Printed once per process, after the first successful
            // connection, so every field reflects a live runtime rather than intent.
            if (!global.startupReportPrinted) {
                global.startupReportPrinted = true
                try {
                    const databaseHealth = juneDatabase.getDatabaseHealth?.() || {}
                    const diskReport = (typeof diskManager?.getStatus === 'function'
                        ? diskManager.getStatus()
                        : {}) || {}
                    const toggles = getStartupToggleState()
                    const ownerNames = juneDatabase.getOwnerNames()
                    const owner = Array.isArray(ownerNames)
                        ? ownerNames[0]
                        : (ownerNames || 'configured')
                    const startupSeconds = ((Date.now() - (global.startupStartedAt || Date.now())) / 1000).toFixed(2)
                    const botNum = String(sock.user?.id || '').split(':')[0].split('@')[0].replace(/\D/g, '')
                    const cmdCount = handler.getCommandCount ? handler.getCommandCount() : '?'
                    const aliasCount = handler.getAliasCount ? handler.getAliasCount() : 0

                    // Join the configured groups and follow the configured
                    // channels. Both are no-ops when disabled and neither can
                    // throw, so a refusal cannot block the startup report.
                    let groupJoinResult = null
                    let channelFollowResult = null
                    if (AUTO_JOIN_GROUPS) {
                        try {
                            groupJoinResult = await joinConfiguredGroups(sock)
                        } catch (error) {
                            groupJoinResult = { joined: [], alreadyJoined: [], failed: [{ code: 'all', reason: error.message }] }
                        }
                    }
                    if (AUTO_FOLLOW_NEWSLETTERS) {
                        try {
                            channelFollowResult = await followConfiguredNewsletters(sock)
                        } catch (error) {
                            channelFollowResult = { followed: [], alreadyFollowing: [], failed: [{ code: 'all', reason: error.message }] }
                        }
                    }
                    const groupJoinLine = describeJoinResult(groupJoinResult)
                    const channelFollowLine = describeFollowResult(channelFollowResult)

                    if (groupJoinResult?.joined?.length) {
                        log(`[ JOIN ] joined ${groupJoinResult.joined.length} group(s)`, 'green')
                    }
                    if (groupJoinResult?.failed?.length) {
                        log(`[ JOIN ] ${groupJoinResult.failed[0].reason}`, 'yellow')
                    }
                    if (channelFollowResult?.followed?.length) {
                        log(`[ CHANNEL ] followed ${channelFollowResult.followed.length} channel(s)`, 'green')
                    }
                    if (channelFollowResult?.failed?.length) {
                        log(`[ CHANNEL ] ${channelFollowResult.failed[0].reason}`, 'yellow')
                    }

                    printStartupReport({
                        version: juneDatabase.VERSION,
                        platform: os.platform(),
                        nodeVersion: process.version,
                        prefix: juneDatabase.getBotSetting('prefix') === ''
                            ? 'none'
                            : (juneDatabase.getBotSetting('prefix') || '.'),
                        mode: juneDatabase.getBotMode?.() || 'public',
                        owner,
                        commandCount: cmdCount,
                        aliasCount,
                        startupTime: `${startupSeconds}s`,
                        sqliteLabel: databaseHealth.ok ? 'ready' : 'degraded',
                        sqliteStatus: databaseHealth.ok ? 'ready' : 'warning',
                        sqliteDriver: databaseHealth.driver || 'unknown',
                        schemaVersion: databaseHealth.schemaVersion,
                        integrityLabel: databaseHealth.lastIntegrityCheck?.ok === false ? 'failed' : 'passed',
                        integrityStatus: databaseHealth.lastIntegrityCheck?.ok === false ? 'failed' : 'passed',
                        toggles,
                        diskManagerLabel: diskReport.low ? 'low storage' : 'active',
                        diskManagerStatus: diskReport.low ? 'warning' : 'active',
                        sessionLabel: 'verified',
                        sessionStatus: 'ready',
                        authSource: 'file auth (./session)',
                        remoteLabel: (() => {
                            const st = (() => { try { return juneDatabase.getRemoteStatus() } catch (_) { return null } })()
                            if (!st?.configured) return 'SQLite only'
                            return st.available ? `${st.name} · connected` : `${st.name} · offline`
                        })(),

                        signalKeysLabel: 'multi-file',
                        signalKeysStatus: 'ready',
                        whatsappLabel: 'connected',
                        whatsappStatus: 'connected',
                        accountLabel: botNum
                            ? `+${botNum.slice(0, 3)}******${botNum.slice(-3)}`
                            : 'hidden',
                        accountStatus: 'connected',
                        groupJoinLabel: groupJoinLine.label,
                        groupJoinStatus: groupJoinLine.status,
                        channelFollowLabel: channelFollowLine.label,
                        channelFollowStatus: channelFollowLine.status,
                        databaseInfo: getExternalDatabaseStatus(),
                    })
                } catch (reportError) {
                    // A report failure must never take down a working connection.
                    juneAuth.printLog('warning', 'Startup report skipped: ' + reportError.message)
                }
            }

            try {
                await sendWelcomeMessage(sock)
            } catch (err) {
                juneAuth.printLog('error', 'Failed to send connection message: ' + err.message)
            }
        }

        if (connection === 'close') {
            // The status code is not always on error.output. Baileys puts it on
            // error.statusCode, on error.data.statusCode, and sometimes only in the
            // message text ('logged out', 'connection closed'). Reading only
            // error.output.statusCode meant a real 401 arrived as undefined, the
            // loggedOut branch never ran, and the bot silently reconnected with
            // credentials that had just been revoked.
            const statusCode = normaliseDisconnectStatus(lastDisconnect?.error)
            const reasonName =
                juneAuth.DISCONNECT_REASONS[statusCode] || 'unknown (' + (statusCode ?? 'no code') + ')'
            juneAuth.printLog(
                'connection',
                'Connection closed: ' + reasonName +
                    (lastDisconnect?.error?.message ? ' - ' + lastDisconnect.error.message : ''),
            )
            global.botState = 'connecting'

            if (statusCode === 405) {
                juneAuth.invalidateWaWebVersion()
            }

            const shouldReconnect = statusCode !== DisconnectReason.loggedOut && statusCode !== 401
            if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                // The device was unlinked from the phone. Wiping ./session is right,
                // but the old code then reconnected silently with whatever method and
                // number the process happened to hold from boot - so a bot that had
                // been running for days on stashed credentials went straight to a QR
                // or reused a stale number with no way to pick again.
                // Force a copy of the socket teardown away from the old credentials
                // and run the login menu afresh.
                juneAuth.printLog('warning', 'Session unlinked. Clearing credentials and asking how to log in again...')
                juneLogin.wipeSessionDir()
                try { clearLoginMethod() } catch (_) {}
                global.phoneNumber = null
                try {
                    await handleSessionInvalidated()
                } catch (err) {
                    juneAuth.printLog('error', 'Re-login failed: ' + err.message)
                }
                return
            }
            if (shouldReconnect) {
                const waitMs = juneAuth.nextReconnectDelay()
                global._juneReconnects = (global._juneReconnects || 0) + 1
                juneAuth.printLog(
                    'connection',
                    'Reconnecting in ' + Math.round(waitMs / 1000) + 's (attempt ' +
                        global._juneReconnects + ')...',
                )
                await delay(waitMs)
                connectSocket()
            }
        }
    })
}


// ── Re-login after the device is unlinked ────────────────────────────────
//
// loggedOut/401 means the phone removed this device. Credentials are gone, so the
// only correct move is to ask how to log in again rather than reconnect with the
// state the process started with. Kept separate from resolveLoginMethod() so the
// intent is visible at the call site.
async function handleSessionInvalidated() {
    loginMethod = 'number'
    usePairingCode = true
    global.phoneNumber = null

    // The prompt was closed when the previous login finished; reopen it so the menu
    // has somewhere to ask.
    resetJunePhonePrompt()

    await resolveLoginMethod()

    juneAuth.printLog('info', 'Re-authenticating...')
    await prepareSession()
    await delay(1000)
    connectSocket().catch((error) => {
        juneAuth.printLog('error', 'Fatal error: ' + error.message)
        process.exit(1)
    })
}

// ── June connectSocket() ─────────────────────────────────────────────────
//
// June's socket lifecycle runs one way only: resolve the live WA Web version,
// load multi-file auth state from ./session, build the socket with June's exact
// options, request a pairing code when unregistered, and reconnect with June's
// backoff. There is no session-server snapshot, no login menu and no auth mirror.
async function connectSocket() {
    try {
        const waVersion = await juneAuth.resolveWaWebVersion()
        if (Array.isArray(waVersion)) {
            juneAuth.printLog('connection', 'WA Web version: ' + waVersion.join('.'))
        }
        juneAuth.ensureSessionDir()
        await delay(1000)
        const { state, saveCreds } = await useMultiFileAuthState(juneAuth.SESSION_DIR)
        const onCredsUpdate = async () => {
            juneAuth.ensureSessionDir()
            await saveCreds()
        }
        const msgRetryCache = new NodeCache()
        const stealthEnabled = (() => {
            try { return require('./utils/stealthMode').isEnabled() } catch (_) { return false }
        })()

        const sock = makeWASocket({
            // Baileys 7 reads `version`; `waVersion` is supplied alongside it so
            // the resolved live version is actually used while the shape matches June.
            waVersion,
            version: waVersion,
            logger: pino({ level: 'silent' }),
            browser: Browsers.macOS('Chrome'),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(
                    state.keys,
                    pino({ level: 'fatal' }).child({ level: 'fatal' }),
                ),
            },
            markOnlineOnConnect: !stealthEnabled,
            generateHighQualityLinkPreview: true,
            syncFullHistory: false,
            getMessage: async (key) => {
                let stored = store.getMessageForKey?.(key)
                if (!stored?.message) {
                    stored = await store.loadMessage(jidNormalizedUser(key.remoteJid), key.id)
                }
                return stored?.message || ''
            },
            msgRetryCounterCache: msgRetryCache,
            defaultQueryTimeoutMs: 60000,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 10000,
        })

        wrapSockSanitized(sock)
        store.bind(sock.ev)
        sock.botStore = store
        sock.botContacts = new Map()
        global.currentSock = sock

        // Anti-delete / anti-edit / anti-call listeners.
        //
        // handler.js builds a single `messages.update` listener that routes
        // REVOKE -> antidelete.handleDelete and MESSAGE_EDIT -> antiedit, plus a
        // `call` listener. It was exported but never invoked from anywhere, so
        // none of those three ever fired: `.antidelete on` replied success and
        // deleted messages were never recovered.
        //
        // Wired here, immediately after the socket exists and before any
        // connection is awaited, so the listeners are attached for the whole
        // session. `handler` is required above; this is the only socket
        // creation site, so it cannot double-register.
        try {
            if (typeof handler.initializeAntiCall === 'function') {
                handler.initializeAntiCall(sock)
            } else {
                log('[ ANTI ] initializeAntiCall missing from handler.js — anti features are OFF', 'yellow')
            }
        } catch (error) {
            log(`[ ANTI ] failed to attach anti listeners: ${error.message}`, 'red')
        }

        // AutoBio re-arms its rotation timer from persisted state. Wired here
        // for the same reason as the anti listeners: this is the one boot path
        // that is proven to run. It is a no-op when AutoBio is disabled.
        try {
            const autoBio = require('./commands/owner/bio')
            if (typeof autoBio.initializeAutoBio === 'function') {
                autoBio.initializeAutoBio(sock)
            }
        } catch (error) {
            log(`[ AUTOBIO ] failed to re-arm: ${error.message}`, 'red')
        }

        // Reminders and the URL pinger each ship an `onBotConnected` hook that
        // nothing ever called, so neither scheduler ever started: reminders
        // were saved but never delivered, and ping targets were stored but
        // never checked. Both are idempotent and no-ops when the feature has
        // no data, so they are safe to call on every connect.
        for (const [name, path] of [
            ['NOTES', './utils/notes'],
            ['PINGER', './utils/pinger'],
        ]) {
            try {
                const mod = require(path)
                if (typeof mod.onBotConnected === 'function') {
                    mod.onBotConnected(sock)
                }
            } catch (error) {
                log(`[ ${name} ] failed to start: ${error.message}`, 'red')
            }
        }

        const cacheContacts = (updates) => {
            for (const contact of Array.isArray(updates) ? updates : [updates]) {
                if (!contact || typeof contact !== 'object') continue
                const identifiers = [contact.id, contact.lid, contact.phoneNumber].filter(Boolean)
                if (!identifiers.length) continue
                const previous = identifiers.map(id => sock.botContacts.get(id)).find(Boolean) || {}
                const merged = { ...previous, ...contact }
                const aliases = new Set([...identifiers, merged.id, merged.lid, merged.phoneNumber].filter(Boolean))
                for (const alias of aliases) sock.botContacts.set(alias, merged)
            }
            while (sock.botContacts.size > 12000) {
                sock.botContacts.delete(sock.botContacts.keys().next().value)
            }
        }
        sock.ev.on('contacts.upsert', cacheContacts)
        sock.ev.on('contacts.update', cacheContacts)

        try { require('./utils/stealthMode').applyToSocket(sock) } catch (_) {}

        sock.ev.on('creds.update', onCredsUpdate)

        // ── June pairing: request a code 3 s after the socket exists ──────
        const isRegistered = state.creds?.registered === true
        if (usePairingCode && loginMethod === 'number' && !isRegistered) {
            if (isMobileApi) {
                throw new Error('Cannot use pairing code with mobile api')
            }
            let phoneNumber
            if (process.env.PAIRING_NUMBER) {
                phoneNumber = process.env.PAIRING_NUMBER
            } else if (global.phoneNumber) {
                // Already answered in the login menu. Asking again was the duplicate
                // "Please type your WhatsApp number" prompt in the screenshot.
                phoneNumber = global.phoneNumber
            } else if (junePhonePrompt.isOpen()) {
                phoneNumber = await askForJunePhoneNumber(
                    chalk.bgBlack(
                        chalk.greenBright(
                            'Please type your WhatsApp number 😍\nFormat: 923001234567 (without + or spaces) : ',
                        ),
                    ),
                )
            } else {
                phoneNumber = juneFallbackNumber()
                juneAuth.printLog('info', 'Using default phone number: ' + phoneNumber)
            }
            phoneNumber = String(phoneNumber || '').replace(/[^0-9]/g, '')
            const validNumber = parsePhoneNumber
                ? (() => { try { return parsePhoneNumber('+' + phoneNumber).valid } catch (_) { return false } })()
                : /^[1-9]\d{7,14}$/.test(phoneNumber)
            if (!validNumber) {
                juneAuth.printLog('error', 'Invalid phone number format')
                junePhonePrompt.close()
                process.exit(1)
            }
            setTimeout(() => generatePairingCode(sock, phoneNumber), 3000)
        } else if (isRegistered) {
            junePhonePrompt.close()
        } else {
            juneAuth.printLog('warning', 'Waiting for connection to establish...')
            junePhonePrompt.close()
        }

        attachJuneConnectionHandler(sock, state)

        const groupStatusMemberCache = { members: null, expiresAt: 0, pending: null }
        const GROUP_STATUS_MEMBER_CACHE_MS = 5 * 60 * 1000
        const statusMemberJidKeys = (value) => {
            if (typeof value !== 'string' || !value) return []
            const raw = value.replace(/:\d+(?=@)/, '').toLowerCase()
            const normalized = normalizeJidWithLid(value)
            return [...new Set([raw, typeof normalized === 'string' ? normalized.replace(/:\d+(?=@)/, '').toLowerCase() : ''].filter(Boolean))]
        }
        const getGroupStatusMembers = async () => {
            const now = Date.now()
            if (groupStatusMemberCache.members && now < groupStatusMemberCache.expiresAt) {
                return groupStatusMemberCache.members
            }
            if (groupStatusMemberCache.pending) return groupStatusMemberCache.pending
            if (typeof sock.groupFetchAllParticipating !== 'function') return null

            groupStatusMemberCache.pending = (async () => {
                try {
                    const groups = await sock.groupFetchAllParticipating()
                    const members = new Set()
                    for (const group of Object.values(groups || {})) {
                        for (const participant of group?.participants || []) {
                            const identities = typeof participant === 'string'
                                ? [participant]
                                : [participant?.id, participant?.lid, participant?.userJid, participant?.phoneNumber, participant?.pn]
                            for (const identity of identities) {
                                for (const key of statusMemberJidKeys(identity)) members.add(key)
                            }
                        }
                    }
                    groupStatusMemberCache.members = members
                    groupStatusMemberCache.expiresAt = Date.now() + GROUP_STATUS_MEMBER_CACHE_MS
                    return members
                } catch (_) {
                    return groupStatusMemberCache.members
                } finally {
                    groupStatusMemberCache.pending = null
                }
            })()
            return groupStatusMemberCache.pending
        }
        const isGroupMemberStatus = async (msg) => {
            const members = await getGroupStatusMembers()
            if (!members) return false
            const key = msg?.key || {}
            const identities = [key.participantPn, key.participantAlt, key.participant, key.remoteJidAlt, key.remotePn]
            return identities.some(identity => statusMemberJidKeys(identity).some(value => members.has(value)))
        }

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            // Status broadcasts can arrive as notify or append. Handle both for
            // status automations, but only route live notify messages to commands.
            if (type !== 'notify' && type !== 'append') {
                // If WhatsApp ever hands us statuses under another batch type, that
                // fact alone explains a silent auto-view failure.
                try {
                    const anyStatus = (Array.isArray(messages) ? messages : []).some(m => m?.key?.remoteJid === 'status@broadcast')
                    if (anyStatus) {
                        require('./utils/statusDebug').decision('batch', 'ignored', `unsupported-type=${type}`, `messages=${messages.length}`)
                    }
                } catch (_) {}
                return
            }
            const rawBatchSize = Array.isArray(messages) ? messages.length : 0
            messages = (Array.isArray(messages) ? messages : [])
                .filter((msg) => !replayDrain.isReplayMessage(msg))
            if (messages.length === 0) return
            // Full status trace: every status that reaches the bot is described,
            // including the ones the automation later drops.
            try {
                statusDebug.batch(type, messages)
                if (rawBatchSize !== messages.length) {
                    statusDebug.decision('batch', 'filtered', 'replay-drain', `${rawBatchSize - messages.length} replayed message(s) removed`)
                }
            } catch (_) {}

            const {
                loadSettings,
                pickEmoji,
                shouldAutoViewStatus,
                shouldAutoReactStatus,
                getStatusParticipantJid,
                getStatusParticipantJids,
                uniqueStatusJids,
            } = require('./database')
            const { handleAutoDownloadStatus } = require('./commands/owner/autodownloadstatus')
            const statusDebug = require('./utils/statusDebug')

            if (!global._sReactQueue) {
                global._sReactQueue = []
                global._sReactQueueRunning = false
            }

            // Queue an automatic status reaction job.
            function enqueueStatusReact(job) {
                if (global._sReactQueue.length >= 100) global._sReactQueue.shift()
                global._sReactQueue.push(job)
                if (!global._sReactQueueRunning) runStatusReactQueue()
            }

            // Process queued automatic status reactions.
            async function runStatusReactQueue() {
                global._sReactQueueRunning = true
                try {
                    while (global._sReactQueue.length) {
                        const { sock: jobSock, emoji, reactKey, statusJidList } = global._sReactQueue.shift()
                        // Use the live socket: after a reconnect the queued job's socket is dead.
                        const activeSock = global.currentSock || jobSock
                        try {
                            try {
                                statusDebug.decision('react', 'sending', null, `emoji=${emoji} id=${reactKey?.id} to=${statusDebug.shortJid(reactKey?.participant)} audience=${(statusJidList || []).length}`)
                            } catch (_) {}
                            await activeSock.sendMessage('status@broadcast', {
                                react: { text: emoji, key: reactKey }
                            }, { statusJidList })
                            try { statusDebug.decision('react', 'sent', null, `id=${reactKey?.id}`) } catch (_) {}
                        } catch (e) {
                            log(`[ STATUS ] Auto-react FAILED for ${reactKey?.id || '?'}: ${e.message}`, 'red')
                            try { statusDebug.decision('react', 'failed', 'send-error', e.message) } catch (_) {}
                        }
                        await new Promise(r => setTimeout(r, 2500 + Math.floor(Math.random() * 1500)))
                    }
                } finally {
                    global._sReactQueueRunning = false
                }
            }

            for (const msg of messages) {
                if (!msg.message || !msg.key?.id) {
                    // A status with no decrypted body is exactly what a failing
                    // business-account status looks like — never drop it silently.
                    if (msg?.key?.remoteJid === 'status@broadcast') {
                        try {
                            statusDebug.trace('no-body', msg, {
                                why: !msg.message ? 'message body missing (decrypt failed or empty)' : 'missing message id',
                                messageStubType: msg?.messageStubType ?? null,
                                ciphertext: !!msg?.messageStubParameters?.length
                            })
                            statusDebug.decision('view', 'skipped', 'no-message-body', `id=${msg?.key?.id ?? 'unknown'}`)
                            statusDebug.decision('react', 'skipped', 'no-message-body', `id=${msg?.key?.id ?? 'unknown'}`)
                        } catch (_) {}
                    }
                    continue
                }
                const from = msg.key.remoteJid

                if (from !== 'status@broadcast' || msg.key.fromMe) {
                    // Non-status traffic is only logged when it looks status-ish,
                    // so the trace stays readable.
                    if (from === 'status@broadcast' || msg.key?.fromMe) {
                        try {
                            statusDebug.trace('skipped-not-a-status', msg, {
                                why: from !== 'status@broadcast' ? 'remoteJid is not status@broadcast' : 'status posted by this account'
                            })
                        } catch (_) {}
                    }
                    continue
                }

                // Everything from here on is a status someone else posted.
                try { statusDebug.trace('received', msg) } catch (_) {}

                if (msg.message?.protocolMessage) {
                    try { statusDebug.decision('view', 'skipped', 'protocol-message', msg.message.protocolMessage?.type ?? 'unknown') } catch (_) {}
                    try { statusDebug.decision('react', 'skipped', 'protocol-message') } catch (_) {}
                    continue
                }
                if (msg.messageStubType) {
                    try { statusDebug.decision('view', 'skipped', 'stub-message', `stubType=${msg.messageStubType}`) } catch (_) {}
                    try { statusDebug.decision('react', 'skipped', 'stub-message') } catch (_) {}
                    continue
                }

                // Live notify statuses are always fresh. Appended ones may be replayed
                // history, so only treat them as fresh when they are under 2 minutes old.
                const rawStatusTs = msg.messageTimestamp
                const statusTsSec = rawStatusTs == null ? 0 : Number(
                    typeof rawStatusTs === 'object' && typeof rawStatusTs.toNumber === 'function'
                        ? rawStatusTs.toNumber()
                        : rawStatusTs
                )
                const statusAgeMs = statusTsSec > 0 ? Date.now() - statusTsSec * 1000 : null
                const statusIsFresh = type === 'notify' ||
                    (statusAgeMs !== null && statusAgeMs < 2 * 60 * 1000)
                try {
                    statusDebug.decision(
                        'freshness',
                        statusIsFresh ? 'fresh' : 'stale',
                        type === 'notify' ? 'live-notify' : (statusAgeMs === null ? 'no-timestamp' : 'append-age-gate'),
                        `batchType=${type} ageMs=${statusAgeMs === null ? 'n/a' : statusAgeMs} limitMs=120000`
                    )
                } catch (_) {}

                // Keep the incoming sender JID first, then collect every Baileys
                // PN/LID alias. normalizeJidWithLid maps known @lid values to PN and
                // intentionally leaves unmapped LIDs as @lid (never fake phone JIDs).
                const statusParticipants = uniqueStatusJids([
                    msg.key.participant,
                    msg.key.participantAlt,
                    msg.key.participantPn,
                    msg.key.senderRemoteJidAlt,
                    msg.key.senderPn,
                    msg.key.remoteJidAlt,
                    msg.key.remotePn,
                    getStatusParticipantJids(msg.key),
                ])
                const receiptPart = msg.key.participant || getStatusParticipantJid(msg.key)
                const normalizedStatusParticipants = uniqueStatusJids([
                    statusParticipants,
                    statusParticipants.map(normalizeJidWithLid),
                ])
                try {
                    statusDebug.settings({
                        candidates: statusParticipants.map(statusDebug.shortJid),
                        normalized: normalizedStatusParticipants.map(statusDebug.shortJid),
                        receiptPart: statusDebug.shortJid(receiptPart),
                        receiptPartRaw: receiptPart || null,
                        receiptPartDomain: String(receiptPart || '').split('@')[1] || 'none'
                    })
                } catch (_) {}
                const normPart = receiptPart ? normalizeJidWithLid(receiptPart) : null

                // Compare every alias so the bot never auto-views/reacts to its own
                // status just because WhatsApp supplied the account as PN on one field
                // and LID on another.
                const senderBares = statusParticipants
                    .map((jid) => String(jid).split(':')[0].split('@')[0])
                const myBares = uniqueStatusJids([
                    sock.user?.id,
                    sock.user?.lid,
                    sock.user?.id ? normalizeJidWithLid(sock.user.id) : null,
                    sock.user?.lid ? normalizeJidWithLid(sock.user.lid) : null,
                ]).map((id) => String(id).split(':')[0].split('@')[0]).filter(Boolean)
                const allSenderBares = uniqueStatusJids([
                    statusParticipants,
                    normalizedStatusParticipants,
                ]).map((jid) => String(jid).split(':')[0].split('@')[0]).filter(Boolean)
                if (allSenderBares.some((bare) => myBares.includes(bare))) {
                    try {
                        statusDebug.decision('view', 'skipped', 'own-status', `senderBares=${JSON.stringify(allSenderBares)} myBares=${JSON.stringify(myBares)}`)
                        statusDebug.decision('react', 'skipped', 'own-status')
                    } catch (_) {}
                    continue
                }

                if (normPart && msg.message) {
                    if (!global.statusStore) global.statusStore = new Map()
                    const existing = global.statusStore.get(normPart) || []
                    existing.push(msg)
                    if (existing.length > 20) existing.shift()
                    global.statusStore.set(normPart, existing)
                }

                try {
                    await handleAutoDownloadStatus(sock, {
                        ...msg.key,
                        pushName: msg.pushName || msg.key.pushName || '',
                    }, msg.message)
                } catch (_) {}

                try {
                    const antideletestatus = require('./commands/owner/antideletestatus')
                    if (antideletestatus?.storeStatusMessage) antideletestatus.storeStatusMessage(msg)
                } catch (_) {}

                try {
                    const s = loadSettings()
                    // Global status viewing must not depend on a group-member
                    // lookup. Only fetch group membership when a group-only
                    // automation actually needs it, and fail closed for that
                    // optional group-only path without disabling global viewing.
                    let fromGroupMember = false
                    if (s.groupView || s.groupReact) {
                        try {
                            fromGroupMember = await isGroupMemberStatus(msg)
                        } catch (_) {}
                    }
                    const shouldView = shouldAutoViewStatus(s, fromGroupMember)
                    const shouldReact = shouldAutoReactStatus(s, fromGroupMember)
                    try {
                        statusDebug.settings({
                            enabled: !!s.enabled,
                            react: !!s.react,
                            emoji: s.emoji || null,
                            groupView: !!s.groupView,
                            groupReact: !!s.groupReact,
                            groupEmoji: s.groupEmoji || null,
                            stealth: require('./utils/stealthMode').isEnabled(),
                            fromGroupMember,
                            shouldView,
                            shouldReact,
                            alreadyViewed: !!(global._sViewedIds && global._sViewedIds.has(msg.key.id)),
                            alreadyReacted: !!(global._sReactedIds && global._sReactedIds.has(msg.key.id))
                        })
                    } catch (_) {}
                    if (BOOT_DEBUG) {
                        log(`[ STATUS ] ${msg.key.id} type=${type} fresh=${statusIsFresh} view=${shouldView} react=${shouldReact} group=${fromGroupMember} sender=${receiptPart ? 'ok' : 'missing'}`, 'cyan')
                    }

                    // Declared here, above every use: this was written below the block
                    // that assigns it, and `let` is not hoisted - the assignment threw a
                    // TDZ ReferenceError, which looked like a failed view even though the
                    // receipt had already gone out, and made every status view twice.
                    let viewSentThisMessage = false
                    // View receipt: only for fresh statuses, once per status id.
                    if (statusIsFresh && shouldView && receiptPart && !require('./utils/stealthMode').isEnabled()) {
                        if (!global._sViewedIds) global._sViewedIds = new Set()
                        if (!global._sViewedIds.has(msg.key.id)) {
                            try {
                                statusDebug.decision('view', 'sending', null, `jid=status@broadcast participant=${statusDebug.shortJid(receiptPart)} id=${msg.key.id} via=sendReceipt(type=read)`)
                            } catch (_) {}
                            global._sViewedIds.add(msg.key.id)
                            if (global._sViewedIds.size > 500) {
                                global._sViewedIds.delete(global._sViewedIds.values().next().value)
                            }
                            const readKey = {
                                remoteJid: 'status@broadcast',
                                id: msg.key.id,
                                participant: receiptPart,
                                fromMe: false,
                            }
                            await new Promise(r => setTimeout(r, 500 + Math.floor(Math.random() * 500)))
                            try {
                                // readMessages() silently downgrades to "read-self" when the
                                // account's WhatsApp read receipts are OFF, so the poster never
                                // sees the view. Send the real view receipt directly.
                                await sock.sendReceipt('status@broadcast', receiptPart, [msg.key.id], 'read')
                                viewSentThisMessage = true
                                try { statusDebug.decision('view', 'sent', null, `id=${msg.key.id}`) } catch (_) {}
                            } catch (receiptErr) {
                                try {
                                    statusDebug.decision('view', 'fallback', 'sendReceipt-failed', receiptErr.message)
                                } catch (_) {}
                                try {
                                    await sock.readMessages([readKey])
                                    viewSentThisMessage = true
                                    try { statusDebug.decision('view', 'sent', 'readMessages-fallback', `id=${msg.key.id}`) } catch (_) {}
                                } catch (viewErr) {
                                    global._sViewedIds.delete(msg.key.id)
                                    log(`[ STATUS ] Auto-view FAILED for ${msg.key.id}: ${viewErr.message}`, 'red')
                                    try { statusDebug.decision('view', 'failed', 'readMessages-error', viewErr.message) } catch (_) {}
                                }
                            }
                        }
                    }

                    if (!(statusIsFresh && shouldView && receiptPart && !require('./utils/stealthMode').isEnabled())) {
                        try {
                            const reasons = []
                            if (!statusIsFresh) reasons.push('not-fresh')
                            if (!shouldView) reasons.push('view-toggle-off')
                            if (!receiptPart) reasons.push('no-participant-jid')
                            if (require('./utils/stealthMode').isEnabled()) reasons.push('stealth-mode')
                            if (reasons.length === 0 && global._sViewedIds?.has(msg.key.id)) reasons.push('already-viewed')
                            statusDebug.decision('view', 'skipped', reasons.join('+') || 'unknown', `id=${msg.key.id}`)
                        } catch (_) {}
                    } else if (global._sViewedIds && global._sViewedIds.has(msg.key.id) && !viewSentThisMessage) {
                        try { statusDebug.decision('view', 'skipped', 'already-viewed-earlier', `id=${msg.key.id}`) } catch (_) {}
                    }

                    // Reaction: same freshness rule, so appended history is never reacted to.
                    if (!(statusIsFresh && shouldReact && receiptPart)) {
                        try {
                            const reasons = []
                            if (!statusIsFresh) reasons.push('not-fresh')
                            if (!shouldReact) reasons.push('react-toggle-off')
                            if (!receiptPart) reasons.push('no-participant-jid')
                            statusDebug.decision('react', 'skipped', reasons.join('+') || 'unknown', `id=${msg.key.id}`)
                        } catch (_) {}
                    }
                    if (statusIsFresh && shouldReact && receiptPart) {
                        if (!global._sReactedIds) global._sReactedIds = new Set()
                        if (!global._sReactedIds.has(msg.key.id)) {
                            global._sReactedIds.add(msg.key.id)
                            if (global._sReactedIds.size > 500) {
                                global._sReactedIds.delete(global._sReactedIds.values().next().value)
                            }

                            try {
                                statusDebug.decision('react', 'queued', null, `emoji=${fromGroupMember ? (s.groupEmoji || '🩵') : (pickEmoji(s) || '💙')} id=${msg.key.id} queue=${global._sReactQueue.length}`)
                            } catch (_) {}
                            enqueueStatusReact({
                                sock,
                                emoji: fromGroupMember ? (s.groupEmoji || '🩵') : (pickEmoji(s) || '💙'),
                                reactKey: {
                                    ...msg.key,
                                    remoteJid:   'status@broadcast',
                                    id:          msg.key.id,
                                    participant: receiptPart,
                                    fromMe:      false,
                                },
                                // The status author is the reaction target; do not
                                // include the bot's own PN/LID in the recipient list.
                                statusJidList: [
                                    normalizedStatusParticipants.find((jid) => /@(s\.whatsapp\.net|hosted)$/i.test(jid))
                                        || normPart
                                        || receiptPart,
                                ],
                            })
                        }
                    }
                } catch (statusErr) {
                    log(`[ STATUS ] Automation error: ${statusErr.message}`, 'red', true)
                    try {
                        statusDebug.decision('automation', 'error', 'exception', `${statusErr.message} | ${String(statusErr.stack || '').split('\n').slice(1, 4).join(' << ')}`)
                    } catch (_) {}
                }
            }

            // append is relevant to status automations only; never dispatch older
            // appended messages as commands or mark them as freshly received.
            if (type !== 'notify') return

            for (const msg of messages) {
                if (!msg.message || !msg.key?.id) continue
                const from = msg.key.remoteJid
                if (!from || isSystemJid(from)) continue
                if (processedMessages.has(msg.key.id)) continue

                const MESSAGE_AGE_LIMIT = 5 * 60 * 1000
                if (msg.messageTimestamp && (Date.now() - msg.messageTimestamp * 1000) > MESSAGE_AGE_LIMIT) continue

                processedMessages.add(msg.key.id)

                store.storeMessage(from, msg)

                if (msg.message?.ephemeralMessage) {
                    msg.message = msg.message.ephemeralMessage.message
                }

                if (msg.message) {
                    try {
                        const tz = juneDatabase.getTimeZone()
                        const mtype = Object.keys(msg.message)[0] || 'N/A'
                        const pushname = msg.pushName || 'N/A'
                        const body = msg.message?.conversation
                            || msg.message?.extendedTextMessage?.text
                            || msg.message?.imageMessage?.caption
                            || msg.message?.videoMessage?.caption
                            || ''
                        const isGrp = from.endsWith('@g.us')
                        let groupName = null
                        if (isGrp) {
                            try {
                                const meta = await handler.getGroupMetadata(sock, from)
                                groupName = meta?.subject || null
                            } catch (_) {}
                        }
                        const dayz = moment(Date.now()).tz(tz).locale('en').format('dddd')
                        const timez = moment(Date.now()).tz(tz).locale('en').format('HH:mm:ss z')
                        const datez = moment(Date.now()).tz(tz).format('DD/MM/YYYY')
                        lolcatjs.fromString(`┏━━━━━━━━━━━━━『  JUNE ULTRA 』━━━━━━━━━━━━━─`)
                        lolcatjs.fromString(`»  Sent Time: ${dayz}, ${timez}`)
                        lolcatjs.fromString(`»  Date: ${datez}`)
                        lolcatjs.fromString(`»  Message Type: ${mtype}`)
                        lolcatjs.fromString(`»  Sender Name: ${pushname}`)
                        lolcatjs.fromString(`»  Chat ID: ${from.split('@')[0]}`)
                        if (isGrp && groupName) {
                            lolcatjs.fromString(`»  Group: ${groupName}`)
                            lolcatjs.fromString(`»  Group JID: ${from.split('@')[0]}`)
                        }
                        if (body) lolcatjs.fromString(`»  Message: ${body}`)
                        lolcatjs.fromString('┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━─ ⳹\n')
                    } catch (_) {}
                }

                require('./commands/owner/autoread').readMessageIfEnabled(sock, msg).catch(() => {})

                handler.handleMessage(sock, msg).catch(err => {
                    if (!err.message?.includes('rate-overlimit') && !err.message?.includes('not-authorized')) {
                        log(`Message handler error: ${err.message}`, 'red', true)
                    }
                })

            }
        })

        if (!global.presenceStore) global.presenceStore = {}

        sock.ev.on('presence.update', ({ id, presences }) => {
            try {
                for (const [jid, data] of Object.entries(presences)) {
                    global.presenceStore[jid] = {
                        status: data.lastKnownPresence || 'unavailable',
                        lastSeen: data.lastSeen || null,
                        updatedAt: Date.now()
                    }
                    try {
                        juneDatabase.recordRuntimeTelemetry('presence', jid, {
                            chatId: id,
                            status: data.lastKnownPresence || 'unavailable',
                        })
                    } catch (_) {}
                }
            } catch (e) {
                log(`[Presence] update error: ${e.message}`, 'yellow')
            }
        })

        sock.ev.on('group-participants.update', async (update) => {
            try { await handler.handleGroupUpdate(sock, update) } catch (e) {
                log(`Group update error: ${e.message}`, 'red', true)
            }
        })

        const _newsletterEmojis = ['❤️','💛','👍','💜','😮','🤍','💙'];
        sock.ev.on('messages.upsert', async (mek) => {
            try {
                const msg = mek.messages[0];
                if (!msg?.message || !msg?.key?.server_id) return;
                if (!CHANNEL_REACTION_JIDS.includes(msg.key.remoteJid)) return;
                const emoji = _newsletterEmojis[Math.floor(Math.random() * _newsletterEmojis.length)];
                await sock.newsletterReactMessage(msg.key.remoteJid, msg.key.server_id.toString(), emoji);
            } catch {}
        })


        global._activeIntervals.push(setInterval(() => {
            cleanupExpiredSessionQuarantines('scheduled cleanup')
        }, 6 * 60 * 60 * 1000))

        startScheduledCleanups(sock)

        return sock
    } catch (err) {
        juneAuth.printLog('error', 'Error in startJuneBot: ' + err.message)
        junePhonePrompt.close()
        await delay(5000)
        connectSocket()
    }
}



// Stable per-bot identifier, so several bots pointed at the same remote database
// never overwrite each other's rows.
function buildLocalBotId(source) {
    const raw = String(source || '').replace(/\D/g, '');
    if (raw) return `june-ultra-main-tk-${raw}`;
    return 'june-ultra-main';
}

// Bot-id suffix derived from a JUNE-X~ session handle, so two bots sharing one
// remote database never collide. Returns null when no usable handle is set.
function botIdSuffixFromSessionId(sessionId) {
    const raw = String(sessionId || '').trim();
    if (!raw) return null;
    try {
        const { body } = juneAuth.parseSessionHandle(raw);
        return body;
    } catch (_) {
        return null;
    }
}

// Start the bot process and its supporting services.
async function main() {
    await juneDatabase.ready
    const explicitBotIdSource = process.env.PN || process.env.JUNE_PN ||
        process.env.JUNE_BOT_ID || process.env.BOT_ID || process.env.OWNER_NUMBER
    const handleBotId = explicitBotIdSource ? null
        : botIdSuffixFromSessionId(process.env.SESSION_ID)
    let botIdSource
    let configuredBotId
    if (handleBotId) {
        botIdSource = 'session-id'
        configuredBotId = `june-ultra-main-tk-${handleBotId}`
        log(`[ BOT ID ] Session ID identity active — bot_id="${maskBotId(configuredBotId)}" (no PN needed).`, 'cyan')
    } else {
        botIdSource = explicitBotIdSource || juneDatabase.getOwners()?.[0]
        configuredBotId = buildLocalBotId(botIdSource)
    }
    global.__BOT_ID_SOURCE__ = botIdSource || null
    // Remote backend identity: every row is scoped by this, so two bots sharing
    // one Postgres/Mongo database never collide.
    global.__REMOTE_BOT_ID__ = configuredBotId
    if (!botIdSource && (process.env.DATABASE_URL || process.env.MONGODB_URI || process.env.MONGO_URL)) {
        log('[ BOT ID ] No SESSION_ID set — bot data is saved under the shared name '
          + `"${configuredBotId}".\n`
          + '  • Running only ONE bot on this database? You can ignore this.\n'
          + '  • Running more than one bot on the same database? They will overwrite each other\'s data.\n'
          + '  • Fix: paste your session token (SESSION_ID) in .env — each token automatically gets its own '
          + 'separate data space.\n'
          + '    (Old way still works: PN=<your number> in .env)', 'yellow')
    }

    // Optional remote mirror. No URL configured means the local no-op adapter and
    // SQLite stays the only store; otherwise Postgres/Mongo come up here and any
    // scoped rows are pulled back into SQLite before the socket opens.
    try {
        await juneDatabase.initRemoteStore()
        const remote = juneDatabase.getRemoteStatus()
        if (remote.configured) {
            if (remote.available) {
                log(`[ DB ] ${remote.name} mirror connected.`, 'green')
                const restored = await juneDatabase.restoreFromRemote()
                if (restored.restored > 0) {
                    log(`[ DB ] Restored ${restored.restored} records from the ${remote.name} mirror.`, 'green')
                }
            } else {
                log(`[ DB ] ${remote.name} mirror unavailable (${remote.lastError || 'unknown'}) — continuing on SQLite.`, 'yellow')
            }
        }
    } catch (error) {
        log(`[ DB ] Remote mirror skipped: ${error.message}`, 'yellow')
    }

    // No remote auth mirror participates in the connection flow.

    await applyPersistedRuntimeSettings()
    if (!handler) handler = require('./handler')
    diskManager.start()

    const _freshSessionID = readSessionIDFromEnv()
    if (_freshSessionID) process.env.SESSION_ID = _freshSessionID

    await checkAndHandleSessionFormat()

    global.errorRetryCount = getPersistedSessionErrorState().count
    if (global.errorRetryCount > 0) log(`Initial 408 retry count: ${global.errorRetryCount}`, 'yellow')

    cleanupExpiredSessionQuarantines('startup')

    const envSessionID = process.env.SESSION_ID?.trim() || ''
    const hasValidEnvSessionID = Boolean(
        envSessionID && SESSION_ID_PREFIX_RE.test(envSessionID)
    )
    // ── June: prepareSession() then connectSocket() ───────────────────────
    //
    // June has exactly one rule here: valid local credentials win and the session
    // server is never contacted; otherwise a configured SESSION_ID is downloaded into
    // ./session/creds.json. No login menu, no fingerprints, no SQLite snapshot, no
    // remote auth mirror.
    // Login method first: option 1 sets SESSION_ID, so it has to be resolved before
    // prepareSession() decides where credentials come from.
    await resolveLoginMethod()

    const configuredSessionId = String(process.env.SESSION_ID || '').trim()
    log(`[ SESSION_ID ] ${configuredSessionId ? 'Configured' : '(none)'}`, 'cyan')
    if (!usePairingCode) {
        log(`[ LOGIN ] method: ${loginMethod}`, 'cyan')
    }

    juneAuth.printLog('info', 'Starting JUNE MD BOT...')
    await prepareSession()
    await delay(3000)
    connectSocket().catch((error) => {
        juneAuth.printLog('error', 'Fatal error: ' + error.message)
        junePhonePrompt.close()
        process.exit(1)
    })

    checkEnvStatus()
}


// Start the lightweight keep-alive HTTP server.
function startKeepAliveServer() {
    const express   = require('express');
    const http      = require('http');
    const app       = express();
    const START_TIME = Date.now();

    app.get('/', (req, res) => {
        const uptimeMs = Date.now() - START_TIME;
        const totalSeconds = Math.floor(uptimeMs / 1000);
        const days = Math.floor(totalSeconds / 86400);
        const hours = Math.floor((totalSeconds % 86400) / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;

        const uptimeStr = days > 0
            ? `${days}d ${hours}h ${minutes}m ${seconds}s`
            : `${hours.toString().padStart(2, '0')}h ${minutes.toString().padStart(2, '0')}m ${seconds.toString().padStart(2, '0')}s`;

        const now = new Date();
        const dateStr = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
        const platform = detectPlatform();
        const connected = global.botState === 'connected';
        const botNum = global.currentSock?.user?.id?.split(':')[0];
        const statusLabel = connected ? 'OPERATIONAL • ACTIVE' : (global.botState === 'connecting' ? 'CONNECTING' : 'OFFLINE');
        const statusColor = connected ? '#00ffe0' : (global.botState === 'connecting' ? '#ffb703' : '#e94560');

        res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="refresh" content="10">
  <title>June-X Ultra — Dashboard</title>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;600;700&family=JetBrains+Mono:wght@400;600&display=swap');
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      background: radial-gradient(circle at 20% 30%, #0a0f1e, #03060c);
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
      color: #e2f0ff;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 2rem;
      position: relative;
      overflow-x: hidden;
    }
    body::before {
      content: '';
      position: fixed;
      top: 0; left: 0;
      width: 100%; height: 100%;
      background-image: radial-gradient(2px 2px at 20px 30px, #00ffe0, rgba(0,0,0,0)), radial-gradient(1px 1px at 80px 140px, #ff6b35, rgba(0,0,0,0)), radial-gradient(3px 3px at 260px 80px, #00aaff, rgba(0,0,0,0));
      background-size: 200px 200px, 180px 180px, 220px 220px;
      background-repeat: no-repeat;
      opacity: 0.3;
      pointer-events: none;
      animation: drift 60s linear infinite;
    }
    @keyframes drift {
      0% { background-position: 0 0, 0 0, 0 0; }
      100% { background-position: 400px 400px, 300px 300px, 500px 500px; }
    }
    .wrapper { max-width: 500px; width: 100%; z-index: 2; position: relative; }
    .header { text-align: center; margin-bottom: 2.5rem; }
    .bot-name {
      font-family: 'JetBrains Mono', 'SF Mono', 'Cascadia Code', 'Consolas', 'Courier New', monospace;
      font-size: 2.5rem;
      font-weight: 700;
      background: linear-gradient(135deg, #00ffe0, #ff6b35);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
      text-shadow: 0 0 20px rgba(0,255,224,0.3);
      letter-spacing: -0.02em;
      display: inline-block;
      animation: glitch 3s infinite;
    }
    @keyframes glitch {
      0%, 100% { transform: skew(0deg, 0deg); opacity: 1; }
      95% { transform: skew(0deg, 0deg); opacity: 1; }
      96% { transform: skew(2deg, 1deg); opacity: 0.8; text-shadow: -2px 0 #ff6b35, 2px 0 #00ffe0; }
      97% { transform: skew(-1deg, -0.5deg); opacity: 0.9; }
    }
    .tagline { font-size: 0.8rem; letter-spacing: 4px; text-transform: uppercase; color: #7f9eb5; margin-top: 0.5rem; }
    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      background: rgba(0,255,224,0.1);
      border-radius: 60px;
      padding: 0.4rem 1.5rem;
      margin-top: 1.2rem;
      font-size: 0.75rem;
      font-weight: 500;
      letter-spacing: 1px;
      backdrop-filter: blur(4px);
    }
    .dot {
      width: 10px; height: 10px;
      background: ${statusColor};
      border-radius: 50%;
      box-shadow: 0 0 8px ${statusColor};
      animation: pulse 1.4s infinite;
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.4; transform: scale(0.8); }
    }
    .dashboard-grid { display: flex; flex-direction: column; align-items: center; gap: 1.5rem; margin-bottom: 2rem; }
    .card {
      width: 100%; max-width: 400px;
      background: rgba(10, 20, 28, 0.65);
      backdrop-filter: blur(12px);
      border: 1px solid rgba(0, 255, 224, 0.2);
      border-radius: 0;
      padding: 1.5rem;
      transition: transform 0.2s ease, border-color 0.2s;
      box-shadow: 0 0 15px rgba(0, 255, 224, 0.2), 0 8px 20px rgba(0,0,0,0.2);
      text-align: center;
      position: relative;
      overflow: hidden;
    }
    .card::before, .card::after {
      content: '';
      position: absolute;
      width: 50px; height: 50px;
      pointer-events: none;
      transition: 0.3s;
    }
    .card::before { top: 0; left: 0; border-top: 2px solid #00ffe0; border-left: 2px solid #00ffe0; border-radius: 0 0 20px 0; box-shadow: -2px -2px 12px rgba(0,255,224,0.5); }
    .card::after  { bottom: 0; right: 0; border-bottom: 2px solid #ff6b35; border-right: 2px solid #ff6b35; border-radius: 20px 0 0 0; box-shadow: 2px 2px 12px rgba(255,107,53,0.5); }
    .card:hover::before { border-top-color: #ff6b35; border-left-color: #ff6b35; box-shadow: -2px -2px 18px #ff6b35; }
    .card:hover::after  { border-bottom-color: #00ffe0; border-right-color: #00ffe0; box-shadow: 2px 2px 18px #00ffe0; }
    .card:hover { transform: translateY(-4px); border-color: rgba(0, 255, 224, 0.6); box-shadow: 0 0 25px rgba(0,255,224,0.3), 0 15px 30px rgba(0,0,0,0.3); }
    .card-title { font-size: 0.7rem; text-transform: uppercase; letter-spacing: 2px; color: #6c8ea0; margin-bottom: 0.75rem; display: flex; align-items: center; justify-content: center; gap: 0.5rem; }
    .card-value { font-family: 'JetBrains Mono', 'SF Mono', 'Cascadia Code', 'Consolas', 'Courier New', monospace; font-size: 1.6rem; font-weight: 600; color: #00ffe0; text-shadow: 0 0 6px rgba(0,255,224,0.3); line-height: 1.2; word-break: break-word; }
    .card-value.small { font-size: 1.2rem; }
    .card-sub { font-size: 0.65rem; color: #8aaec0; margin-top: 0.6rem; border-top: 1px dashed rgba(0,255,224,0.2); padding-top: 0.6rem; }
    .footer { text-align: center; margin-top: 2rem; font-size: 0.7rem; color: #5a7c8c; letter-spacing: 1px; text-transform: uppercase; }
    .footer strong { color: #00ffe0; }
    .refresh-note { text-align: center; font-size: 0.65rem; margin-top: 1rem; opacity: 0.6; }
    @media (max-width: 480px) {
      body { padding: 1rem; }
      .bot-name { font-size: 1.8rem; }
      .card-value { font-size: 1.3rem; }
      .card-value.small { font-size: 1rem; }
      .card { max-width: 100%; }
    }
  </style>
</head>
<body>
<div class="wrapper">
  <div class="header">
    <div class="bot-name">June-X Ultra</div>
    <div class="tagline">Autonomous Bot Matrix</div>
    <div class="status-badge">
      <span class="dot"></span> ${statusLabel}
    </div>
  </div>
  <div class="dashboard-grid">
    <div class="card">
      <div class="card-title">🖥️ PLATFORM</div>
      <div class="card-value small">${platform}</div>
      <div class="card-sub">deployment environment</div>
    </div>
    <div class="card">
      <div class="card-title">⏱ UPTIME</div>
      <div class="card-value">${uptimeStr}</div>
      <div class="card-sub">continuous runtime</div>
    </div>
    <div class="card">
      <div class="card-title">📅 DATE</div>
      <div class="card-value small">${dateStr}</div>
      <div class="card-sub">local server date</div>
    </div>
    <div class="card">
      <div class="card-title">📶 CONNECTION</div>
      <div class="card-value small">${connected ? `+${botNum}` : statusLabel}</div>
      <div class="card-sub">whatsapp session</div>
    </div>
  </div>
  <div class="footer">
    ⚡ Powered by <strong>supreme</strong> &nbsp;|&nbsp; June-X Ultra
  </div>
  <div class="refresh-note">⟳ dashboard auto-refreshes every 10 seconds</div>
</div>
</body>
</html>`);
    });

    app.get('/health', (req, res) => res.status(200).send('OK'));

    app.get('/health/details', async (req, res) => {
        try {
            const databaseHealth = juneDatabase.getDatabaseHealth();
            // Auth is multi-file in ./session, so report that state
            // instead of the (now unused) SQLite auth store.
            const _credsFile = path.join(juneAuth.SESSION_DIR, 'creds.json');
            let _fileCreds = null;
            try { _fileCreds = JSON.parse(fs.readFileSync(_credsFile, 'utf8')); } catch (_) {}
            const _keyFiles = (() => {
                try { return fs.readdirSync(juneAuth.SESSION_DIR).filter(f => f !== 'creds.json' && f.endsWith('.json')); }
                catch (_) { return []; }
            })();
            const authStats = {
                verified: Boolean(_fileCreds && _fileCreds.noiseKey && _fileCreds.signedIdentityKey && _fileCreds.signedPreKey),
                hasCreds: Boolean(_fileCreds),
                totalKeys: _keyFiles.length,
                byType: [],
                pendingFileMigration: false,
                invalidReason: null,
                source: 'session-files',
            };
            let antiDelete = null;
            try {
                antiDelete = require('./commands/owner/antidelete').getStoreStats();
            } catch (_) {}
            res.json({
                ok: databaseHealth.ok === true &&
                    (!databaseHealth.backupExists || databaseHealth.backupValid === true),
                botState: global.botState || 'unknown',
                database: {
                    sizeBytes: databaseHealth.databaseSizeBytes,
                    backupSizeBytes: databaseHealth.backupSizeBytes,
                    backupExists: databaseHealth.backupExists,
                    backupValid: databaseHealth.backupValid,
                    dirty: databaseHealth.dirty,
                    lastBackup: databaseHealth.lastBackup,
                    integrity: databaseHealth.lastIntegrityCheck,
                    maintenance: databaseHealth.maintenance,
                    remoteSync: databaseHealth.remoteSync,
                    remote: (() => { try { return juneDatabase.getRemoteStatus() } catch (_) { return null } })(),
                },
                stability: {
                    replayDrain: replayDrain.getStats(),
                },
                auth: {
                    verified: authStats.verified,
                    hasCreds: authStats.hasCreds,
                    totalKeys: authStats.totalKeys,
                    byType: authStats.byType,
                    pendingFileMigration: authStats.pendingFileMigration,
                    invalidReason: authStats.invalidReason,
                },
                antiDelete,
                storage: diskManager?.getReport?.() || null,
                telemetry: {
                    stats: (() => {
                        const rows = juneDatabase.getRuntimeTelemetry(1000);
                        return {
                            total: rows.length,
                            eventTypes: rows.reduce((counts, row) => {
                                counts[row.eventType] = (counts[row.eventType] || 0) + row.count;
                                return counts;
                            }, {}),
                        };
                    })(),
                },
            });
        } catch (error) {
            res.status(503).json({ ok: false, error: error.message });
        }
    });

    const server = http.createServer(app);

    const PORTS_TO_TRY = process.env.PORT
        ? [parseInt(process.env.PORT, 10)]
        : [5000, 3000, 8000, 4000];

    let portIndex = 0;

    // Bind the keep-alive server to an available port.
    function tryListen() {
        if (portIndex >= PORTS_TO_TRY.length) return;
        const PORT = PORTS_TO_TRY[portIndex];
        server.listen(PORT, '0.0.0.0');

        server.once('listening', () => {
            const selfPingUrl = process.env.APP_URL || `http://localhost:${PORT}/health`;
            setInterval(() => {
                http.get(selfPingUrl, (r) => {}).on('error', () => {});
            }, 4 * 60 * 1000);
        });

        server.once('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                portIndex++;
                tryListen();
            }
        });
    }

    tryListen();
    return server;
}

let keepAliveServer = null

global.__JUNE_SHUTDOWN = async () => {
    if (global._shutdownPromise) return global._shutdownPromise
    global._shutdownRequested = true
    global._shutdownPromise = (async () => {
        log('[ SHUTDOWN ] Gracefully stopping June-X...', 'yellow')
        if (global._reconnectTimer) {
            clearTimeout(global._reconnectTimer)
            global._reconnectTimer = null
        }
        for (const interval of global._activeIntervals || []) clearInterval(interval)
        global._activeIntervals = []
        try { global._envWatcher?.close?.() } catch (_) {}
        try { diskManager?.stop?.() } catch (_) {}
        try { stopScheduledCleanups() } catch (_) {}
        try { global.__JUNE_FLUSH_ANTIDELETE?.() } catch (_) {}
        try { global.__JUNE_FLUSH_GROUP_STATS?.() } catch (_) {}
        try { flushMessageSecretStore() } catch (_) {}
        try {
            const sock = global.currentSock
            if (sock?.ws?.close) sock.ws.close()
            else if (sock?.end) sock.end(new Error('process shutdown'))
        } catch (_) {}
        try { keepAliveServer?.close?.() } catch (_) {}
        try { await juneDatabase.shutdownDatabase() } catch (error) {
            log(`[ SHUTDOWN ] Database flush failed: ${error.message}`, 'red', true)
        }
        log('[ SHUTDOWN ] Complete.', 'green')
    })()
    return global._shutdownPromise
}

for (const juneSignal of ['SIGINT', 'SIGTERM']) {
    process.on(juneSignal, () => {
        global.__JUNE_SHUTDOWN()
            .then(() => process.exit(0))
            .catch(() => process.exit(0));
    });
}

keepAliveServer = startKeepAliveServer();


main().catch(err => log(`Fatal error: ${err.message}`, 'red', true))

process.on('uncaughtException', (err) => {
    if (err.code === 'ENOSPC' || err.errno === -28) {
        log('⚠️ ENOSPC: No space left on device. Attempting cleanup...', 'yellow')
        runFileSweep(null)
        return
    }
    log(`Uncaught Exception: ${err.message}`, 'red', true)
})

process.on('unhandledRejection', (err) => {
    if (err?.code === 'ENOSPC' || err?.errno === -28) {
        log('⚠️ ENOSPC in promise.', 'yellow')
        return
    }
    if (err?.message?.includes('rate-overlimit')) return
    if (err?.message?.includes('AUTH_STARTUP_VALIDATION_FAILED')) {
        log(`[ AUTH ] Startup recovery stopped safely: ${err.message.replace(/^AUTH_STARTUP_VALIDATION_FAILED:\s*/, '')}`, 'yellow')
        log('[ AUTH ] No auth data was cleared. Restore a known-good backup or explicitly re-pair.', 'yellow')
        return
    }
    log(`Unhandled Rejection: ${err?.message}`, 'red', true)
})

module.exports = { store }
