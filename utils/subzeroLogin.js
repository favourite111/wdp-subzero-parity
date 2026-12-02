// SubZero-parity login helpers for .wdp (June-X Ultra).
//
// Reproduces SubZero's pairing-code and QR behaviour exactly:
//   * phone number is collected from PAIRING_NUMBER -> env -> TTY prompt -> owner fallback
//   * digits are stripped, then validated before any request is made
//   * the code is requested 3 s after the socket is created
//   * the code is formatted XXXX-XXXX and printed with SubZero's console styling
//   * QR is opt-in via --qr-code and rendered with the same qrcode options
//
// Source of truth: SubZero @ main (4e3bf48) — index.js lines 40, 110-140, 487-558, 560-575

'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { printLog, delay } = require('./subzeroAuth');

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
    const imported = require('chalk');
    chalk = imported?.default ?? imported;
} catch (_) {
    chalk = makeChalkFallback();
}

// awesome-phonenumber is what SubZero validates with. Keep the require optional so a
// loader image without it still boots, but prefer it whenever it is present.
let parsePhoneNumber = null;
try {
    ({ parsePhoneNumber } = require('awesome-phonenumber'));
} catch (_) {
    parsePhoneNumber = null;
}

/**
 * SubZero: `phoneNumber.replace(/[^0-9]/g, "")` followed by `parsePhoneNumber("+"+n).valid`.
 * Falls back to an E.164 shape check (8-15 digits, non-zero country code) when the
 * awesome-phonenumber package is not installed in the runtime image.
 */
function isValidPhoneNumber(digits) {
    if (!digits) return false;
    if (typeof parsePhoneNumber === 'function') {
        try {
            return parsePhoneNumber('+' + digits).valid;
        } catch (_) {
            return false;
        }
    }
    return /^[1-9]\d{7,14}$/.test(digits);
}

/**
 * SubZero phone-number sources, in order:
 *   1. config.pairingNumber   (settings.js / PAIRING_NUMBER)
 *   2. process.env.PAIRING_NUMBER
 *   3. readline prompt (only when stdin is a TTY and no pairingNumber is set)
 *   4. config.ownerNumber -> fallbackNumber
 *
 * @param {{ pairingNumber?: string, ownerNumber?: string, fallbackNumber?: string }} cfg
 * @param {() => Promise<string>} askForPhoneNumber
 */
async function resolvePhoneNumber(cfg, askForPhoneNumber) {
    let phoneNumber;
    if (cfg.pairingNumber) {
        phoneNumber = cfg.pairingNumber;
    } else if (process.env.PAIRING_NUMBER) {
        phoneNumber = process.env.PAIRING_NUMBER;
    } else if (typeof askForPhoneNumber === 'function') {
        phoneNumber = await askForPhoneNumber(
            chalk.bgBlack(
                chalk.greenBright(
                    'Please type your WhatsApp number 😍\nFormat: 923001234567 (without + or spaces) : ',
                ),
            ),
        );
    } else {
        phoneNumber = cfg.fallbackNumber || cfg.ownerNumber || '263719647303';
        printLog('info', 'Using default phone number: ' + phoneNumber);
    }
    return String(phoneNumber || '').replace(/[^0-9]/g, '');
}

/**
 * SubZero generatePairingCode(): request, format, print.
 * @returns {Promise<boolean>} true when a code was produced
 */
async function requestAndPrintPairingCode(sock, phoneNumber) {
    try {
        let requestPairingCodeResult = await sock.requestPairingCode(phoneNumber);
        requestPairingCodeResult =
            requestPairingCodeResult?.match(/.{1,4}/g)?.join('-') || requestPairingCodeResult;
        console.log(
            chalk.black(chalk.bgGreen('Your Pairing Code : ')),
            chalk.black(chalk.white(requestPairingCodeResult)),
        );
        printLog('success', 'Pairing code generated: ' + requestPairingCodeResult);
        return true;
    } catch (err) {
        printLog('error', 'Pairing code request failed: ' + err.message);
        return false;
    }
}

/**
 * SubZero QR branch: `qrcode.toString(qr, { type: 'terminal', small: true })`
 * called for every distinct `qr` when pairing mode is disabled.
 */
async function renderQr(qr, lastQr) {
    if (!qr || qr === lastQr) return lastQr;
    try {
        const qrcode = require('qrcode');
        console.log(
            await qrcode.toString(qr, {
                type: 'terminal',
                small: true,
            }),
        );
    } catch (err) {
        console.log('QR:', qr);
    }
    return qr;
}

/**
 * Removes every file in the session directory except creds.json and
 * app-state-sync-key-* — identical to SubZero's 180 s janitor pass.
 * Also used right before a pairing retry, where SubZero does the same.
 */
function sweepSessionKeepCore() {
    const dir = path.join(process.cwd(), 'session');
    if (!fs.existsSync(dir)) return { removed: 0, failed: 0 };
    let removed = 0;
    let failed = 0;
    for (const fileName of fs.readdirSync(dir)) {
        if (fileName === 'creds.json') continue;
        if (fileName.startsWith('app-state-sync-key-')) continue;
        try {
            fs.unlinkSync(path.join(dir, fileName));
            removed += 1;
        } catch (_) {
            failed += 1;
        }
    }
    return { removed, failed };
}

/**
 * SubZero calls `rmSync("./session", {recursive:true, force:true})` between
 * pairing attempts. Same path, same flags.
 */
function wipeSessionDir() {
    try {
        fs.rmSync(path.join(process.cwd(), 'session'), { recursive: true, force: true });
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * Builds SubZero's readline surface:
 *   rl is only created when stdin is a TTY and no PAIRING_NUMBER is configured.
 */
function createPhonePrompt(pairingNumber) {
    let rl = null;
    let rlClosed = false;
    if (process.stdin.isTTY && !pairingNumber) {
        rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });
        rl.on('close', () => {
            rlClosed = true;
        });
    }
    const askForPhoneNumber = (prompt) => {
        if (rl && !rlClosed) {
            return new Promise((resolve) => rl.question(prompt, resolve));
        }
        return Promise.resolve('');
    };
    const close = () => {
        if (rl && !rlClosed) {
            rl.close();
            rl = null;
        }
    };
    return { askForPhoneNumber, close, isOpen: () => Boolean(rl && !rlClosed) };
}

module.exports = {
    isValidPhoneNumber,
    resolvePhoneNumber,
    requestAndPrintPairingCode,
    renderQr,
    sweepSessionKeepCore,
    wipeSessionDir,
    createPhonePrompt,
    delay,
};
