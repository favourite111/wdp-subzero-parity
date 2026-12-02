// SubZero-parity authentication layer for .wdp (June-X Ultra).
//
// This module reproduces SubZero's (favourite111/Sub-) WhatsApp authentication and
// login flow verbatim, so the .wdp runtime behaves identically during boot, session
// restore, pairing-code login, QR login and disconnect handling.
//
// Source of truth: SubZero @ main (4e3bf48) — index.js + utils/session.js + utils/print.js
//
// Deliberate parity notes
// -----------------------
//  * Session directory is "<cwd>/session" for every consumer (downloader, validator,
//    useMultiFileAuthState). SubZero mixes process.cwd() and __dirname; that only
//    agrees when the process is launched from its own folder, so it is standardised
//    here to keep one directory.
//  * `waVersion` is SubZero's config key, but Baileys 7 reads `version`. Both are set
//    (see index.js) so the resolver is live AND the config shape matches SubZero.
//  * Everything else — messages, codes, emoji, ordering, delays, retry counts and the
//    exact disconnect table — is copied unchanged.

'use strict';

const path = require('path');
const fs = require('fs');
const zlib = require('zlib');

// Chainable no-op stand-in, used only if chalk is missing entirely.
function makeChalkFallback() {
    const passthrough = (...args) => args.join(' ');
    return new Proxy(passthrough, {
        get(_t, prop) {
            if (prop === 'level') return 0;
            return new Proxy(passthrough, this);
        },
        apply(_t, _this, args) { return args.join(' '); },
    });
}

let chalk;
try {
    // chalk v5+ is ESM-only, so require() returns the namespace and the callable
    // instance lives on .default — the same resolution SubZero uses.
    const imported = require('chalk');
    chalk = imported?.default ?? imported;
} catch (_) {
    chalk = makeChalkFallback();
}

// ─────────────────────────────────────────────────────────────────────────────
// Console formatting — identical to SubZero utils/print.js printLog()
// ─────────────────────────────────────────────────────────────────────────────

const TIME_ZONE = process.env.TIMEZONE || 'Africa/Harare';

function printLog(type, message) {
    const timeOptions = {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        timeZone: TIME_ZONE,
    };
    const stamp = new Date().toLocaleTimeString('en-US', timeOptions);
    const colorMap = {
        info: chalk.blue,
        success: chalk.green,
        warning: chalk.yellow,
        error: chalk.red,
        connection: chalk.cyan,
        store: chalk.magenta,
    };
    const emojiMap = {
        info: '💡',
        success: '✅',
        warning: '⚠️',
        error: '❌',
        connection: '🔌',
        store: '🗄️',
    };
    const paint = colorMap[type] || chalk.white;
    const line = emojiMap[type] || '•';
    console.log(
        chalk.gray.bold('[' + stamp + ']') + ' ' + paint(line) + ' ' + paint(message),
    );
}

// ─────────────────────────────────────────────────────────────────────────────
// Session directory
// ─────────────────────────────────────────────────────────────────────────────

const SESSION_DIR = path.join(process.cwd(), 'session');

function ensureSessionDir() {
    if (!fs.existsSync(SESSION_DIR)) {
        fs.mkdirSync(SESSION_DIR, { recursive: true });
    }
    return SESSION_DIR;
}

// ─────────────────────────────────────────────────────────────────────────────
// Session-server downloader — SubZero utils/session.js
// ─────────────────────────────────────────────────────────────────────────────

// JUNE-X~ handles from the session server.
//
// Protocol:
//   handle : "JUNE-X~" + 4–20 letters/digits   (default body length 6)
//   fetch  : GET <server>/session/<handle>   Accept: text/plain
//   body   : "<prefix>~<base64(gzip(creds.json)))>"
//
// The old JSON format ({ success, session }) is still understood, so the bot
// keeps working against servers that answer that way.
const DEFAULT_SESSION_SERVER_URL = 'https://burning-lorena-eminentbo-ede53cc1.koyeb.app';
const SERVER_URL = (process.env.SESSION_SERVER_URL || DEFAULT_SESSION_SERVER_URL).replace(/\/+$/, '');
const REQUEST_TIMEOUT_MS = Number(process.env.SESSION_TIMEOUT_MS) || 20000;

const HANDLE_PREFIX = /^june-x~/i;
const HANDLE_BODY = /^[A-Za-z0-9]{4,20}$/;
const TERMINAL_STATUSES = new Set([401, 403, 404, 410]);

/** "june-x~abc123" -> { handle: "JUNE-X~abc123", body: "abc123" } */
function parseSessionHandle(raw) {
    const input = String(raw || '').trim();
    if (!input) {
        throw new Error('No session ID given. Set SESSION_ID in .env or config.js.');
    }
    if (!HANDLE_PREFIX.test(input)) {
        throw new Error(
            'Invalid session ID. It must look like "JUNE-X~abc123" (prefix "JUNE-X~" + 4-20 letters/digits).',
        );
    }
    const body = input.slice(7);
    if (!HANDLE_BODY.test(body)) {
        throw new Error(
            `Invalid session ID body "${body}". Expected 4-20 letters or digits after "JUNE-X~".`,
        );
    }
    return { handle: 'JUNE-X~' + body, body };
}

/** base64 -> gunzip -> JSON, or a plain JSON body */
function decodeSessionPayload(payload) {
    const raw = String(payload || '').trim();
    if (!raw) throw new Error('Session server returned an empty response.');

    // legacy JSON shape: { success, session }
    if (raw.startsWith('{')) {
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch {
            parsed = null;
        }
        if (parsed) {
            if (parsed.success === false) throw new Error('Session server returned a failure response.');
            const blob = parsed.session || parsed.creds || parsed;
            if (blob && typeof blob === 'object') return blob;
        }
    }

    // current shape: "<prefix>~<base64(gzip(json))>"
    const tilde = raw.indexOf('~');
    const encoded = tilde >= 0 ? raw.slice(tilde + 1) : raw;
    try {
        const buf = Buffer.from(encoded, 'base64');
        const json = zlib.gunzipSync(buf).toString('utf8');
        const parsed = JSON.parse(json);
        if (parsed && typeof parsed === 'object') return parsed;
    } catch {
        /* fall through to the error below */
    }

    // last attempt: maybe it is gzipped but not base64-wrapped
    try {
        const json = zlib.gunzipSync(Buffer.from(encoded, 'latin1')).toString('utf8');
        const parsed = JSON.parse(json);
        if (parsed && typeof parsed === 'object') return parsed;
    } catch {
        /* ignore */
    }

    throw new Error('Session server returned an invalid session blob (not gzip+base64 JSON).');
}

/** GET <server>/session/<handle> and return the credentials object */
async function fetchSessionCredentials(handle) {
    const url = `${SERVER_URL}/session/${encodeURIComponent(handle)}`;
    let response;
    try {
        response = await fetch(url, {
            headers: { Accept: 'text/plain, application/json' },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (cause) {
        throw new Error(`Session server unreachable (${SERVER_URL}): ${cause.message}`);
    }

    const bodyText = (await response.text()).trim();

    if (!response.ok) {
        if (TERMINAL_STATUSES.has(response.status)) {
            throw new Error(
                `Session ID ${handle} was rejected by the session server (HTTP ${response.status}). ` +
                'It is unknown or has been revoked — generate a new one.',
            );
        }
        const detail = bodyText && bodyText.length < 200 ? ` — ${bodyText}` : '';
        throw new Error(`Session server returned HTTP ${response.status}${detail}`);
    }

    return decodeSessionPayload(bodyText);
}

/** Writes session/creds.json and returns the credentials object */
async function saveSessionCredentials(creds) {
    ensureSessionDir();
    const credsPath = path.join(SESSION_DIR, 'creds.json');
    fs.writeFileSync(credsPath, JSON.stringify(creds, null, 2), 'utf8');
    return credsPath;
}

/**
 * Download a session from the session server and store it locally.
 * Called from index.js as: await downloadSession(config.sessionId)
 */
async function downloadSession(sessionId) {
    const { handle } = parseSessionHandle(sessionId);
    console.log(`[ 🔄 ] Downloading session credentials (${handle}) from ${SERVER_URL}`);
    try {
        const creds = await fetchSessionCredentials(handle);
        const credsPath = await saveSessionCredentials(creds);
        console.log('[ ✅ ] Credentials loaded and saved successfully');
        console.log(`[ 📁 ] Saved to ${credsPath}`);
        return creds;
    } catch (err) {
        console.error('❌ Error loading session:', err.message);
        throw err;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Session validation — SubZero validateSession()
// ─────────────────────────────────────────────────────────────────────────────

function validateSession() {
    const credsPath = path.join(SESSION_DIR, 'creds.json');
    try {
        if (!fs.existsSync(credsPath)) {
            return false;
        }
        const fileContents = fs.readFileSync(credsPath, 'utf8');
        if (!fileContents || fileContents.trim().length === 0) {
            printLog('warning', 'creds.json exists but is empty');
            return false;
        }
        try {
            const parsed = JSON.parse(fileContents);
            if (!parsed.noiseKey || !parsed.signedIdentityKey || !parsed.signedPreKey) {
                printLog('warning', 'creds.json is missing required fields');
                return false;
            }
            if (parsed.registered === false) {
                printLog('warning', 'Session not registered. Clearing for fresh pairing...');
                try {
                    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
                } catch (err) { /* ignore */ }
                return false;
            }
            printLog('success', 'Valid and registered session credentials found');
            return true;
        } catch (err) {
            printLog('warning', 'creds.json contains invalid JSON');
            return false;
        }
    } catch (err) {
        printLog('error', 'Error checking session validity: ' + err.message);
        return false;
    }
}

/**
 * SubZero prepareSession().
 *
 * Local credentials always win: the session server is only contacted when no valid
 * local session exists AND a SESSION_ID is configured.
 */
async function prepareSession(sessionId) {
    ensureSessionDir();
    if (!sessionId) {
        if (validateSession()) {
            printLog('success', 'Existing session found. Using saved credentials');
            return true;
        }
        return false;
    }
    if (validateSession()) {
        return true;
    }
    try {
        await downloadSession(sessionId);
        await delay(2000);
        if (validateSession()) {
            printLog('success', 'Session file verified and valid');
            await delay(1000);
            return true;
        } else {
            printLog('error', 'Session Data Valid ❄️');
            return false;
        }
    } catch (err) {
        printLog('error', 'Error downloading session: ' + err.message);
        return false;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// WhatsApp Web version — SubZero resolveWaWebVersion()
// ─────────────────────────────────────────────────────────────────────────────

// Baileys pins a WA Web version at publish time. Once that pin ages out, WhatsApp
// rejects the handshake with 405 "Connection Failure" and the bot loops forever.
// So ask web.whatsapp.com for the live version instead of trusting the pin.
let consecutiveCloses = 0;
let cachedWaWebVersion = null;
let cachedWaWebVersionAt = 0;
const WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000;

let fetchLatestBaileysVersionRef = null;
function bindVersionFetcher(fn) {
    fetchLatestBaileysVersionRef = fn;
}

async function resolveWaWebVersion() {
    const now = Date.now();
    if (cachedWaWebVersion && now - cachedWaWebVersionAt < WA_VERSION_TTL_MS) return cachedWaWebVersion;

    // 1) Baileys' own live resolver (present in newer builds)
    try {
        const baileysModule = require('@whiskeysockets/baileys');
        if (typeof baileysModule.fetchLatestWaWebVersion === 'function') {
            const result = await baileysModule.fetchLatestWaWebVersion();
            if (result?.version && result.isLatest !== false) {
                cachedWaWebVersion = result.version;
                cachedWaWebVersionAt = now;
                return result.version;
            }
        }
    } catch { /* ignore */ }

    // 2) read client_revision straight out of web.whatsapp.com/sw.js
    try {
        const response = await fetch('https://web.whatsapp.com/sw.js', {
            headers: { 'user-agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(10000),
        });
        const body = await response.text();
        const match = /client_revision\D{0,8}(\d{7,})/.exec(body);
        if (match) {
            const version = [2, 3000, Number(match[1])];
            cachedWaWebVersion = version;
            cachedWaWebVersionAt = now;
            return version;
        }
    } catch { /* ignore */ }

    // 3) fall back to whatever Baileys ships
    try {
        const { version } = await fetchLatestBaileysVersionRef();
        return version;
    } catch {
        return undefined;
    }
}

function invalidateWaWebVersion() {
    cachedWaWebVersion = null;
    cachedWaWebVersionAt = 0;
}

function noteConnectionOpen() {
    consecutiveCloses = 0;
}

function nextReconnectDelay() {
    consecutiveCloses += 1;
    return Math.min(5000 * Math.pow(1.6, consecutiveCloses - 1), 60000);
}

// Baileys disconnect codes -> readable names (shown in the console on connection close)
const DISCONNECT_REASONS = {
    401: 'loggedOut (session unlinked)',
    408: 'timedOut (no response from WhatsApp)',
    411: 'multideviceMismatch',
    428: 'connectionClosed (socket dropped)',
    440: 'connectionReplaced (same session open somewhere else!)',
    500: 'badSession (session file is broken)',
    501: 'restartRequired',
    503: 'unavailable (WhatsApp service unavailable)',
    515: 'restartRequired (needs a restart)',
};

// ─────────────────────────────────────────────────────────────────────────────

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
    SESSION_DIR,
    SERVER_URL,
    DEFAULT_SESSION_SERVER_URL,
    printLog,
    ensureSessionDir,
    validateSession,
    prepareSession,
    downloadSession,
    parseSessionHandle,
    decodeSessionPayload,
    resolveWaWebVersion,
    invalidateWaWebVersion,
    bindVersionFetcher,
    noteConnectionOpen,
    nextReconnectDelay,
    DISCONNECT_REASONS,
    delay,
};
