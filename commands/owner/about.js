/**
 * about — the text under your name (WhatsApp Web calls it "About").
 *
 *   .about                → read the current one back
 *   .about Free to chat   → set it
 *   .about clear          → remove it
 *
 * ── Why this is safe (unlike .favchat) ─────────────────────────────────────
 *
 * This is a plain IQ stanza, not app state:
 *
 *   <iq type="set" xmlns="status" to="s.whatsapp.net">
 *     <status>Free to chat</status>
 *   </iq>
 *
 * No collection, no version, no LT hash, so the APP_STATE_UNSYNCED_ALLOWED
 * hazard does not apply and it cannot unlink a device.
 *
 * ── The bug this command had, and the fix ─────────────────────────────────
 *
 * The first version reported "Sent, but the read-back does not match" on a
 * write that had actually succeeded. The write was fine both times; the
 * read-back was broken.
 *
 * `sock.user.id` carries a DEVICE SUFFIX:
 *
 *   2348158109977:20@s.whatsapp.net
 *                 ^^^ device 20, not part of the account
 *
 * Feeding that to `fetchStatus` makes the USync lookup miss, because USync
 * keys on the bare user JID. It comes back empty and looks like the write
 * failed. `jidNormalizedUser()` strips the device suffix:
 *
 *   2348158109977@s.whatsapp.net
 *
 * That one call is the whole fix. The 2026-12-03 log confirms it: the
 * read-back then returned the text with setAt 08:23:29Z — the timestamp of
 * the write that had been reported as failed. It had worked all along.
 *
 * Never pass a raw `sock.user.id` into a lookup. Normalise first.
 *
 * ── Why a read-back at all ────────────────────────────────────────────────
 *
 * .favchat reported success and did nothing. Every write here is read back
 * and compared before the reply claims anything.
 */

/**
 * `jidNormalizedUser` comes from the SDK. The local fallback exists only so
 * this file still loads if the library moves it: drop the ":<device>" suffix
 * but KEEP the server part, so 2348:20@s.whatsapp.net -> 2348@s.whatsapp.net.
 * A bare number with no server would make the USync lookup miss, which is the
 * exact failure this command is here to avoid.
 */
const { jidNormalizedUser } = (() => {
    try {
        const sdk = require('@whiskeysockets/baileys');
        if (typeof sdk.jidNormalizedUser === 'function') return sdk;
    } catch {
        /* fall through */
    }
    return {
        jidNormalizedUser: (jid) => {
            const raw = String(jid || '');
            const at = raw.indexOf('@');
            if (at === -1) return raw.split(':')[0];
            return `${raw.slice(0, at).split(':')[0]}${raw.slice(at)}`;
        },
    };
})();

const MAX_LEN = 139;
const TAG = '[ ABOUT ]';

const logged = [];
function log(line) {
    const text = `${TAG} ${line}`;
    logged.push(text);
    try {
        console.log(text);
    } catch {
        /* console unavailable — the buffer still has it */
    }
}

/** Show a value in logs without exploding on objects/circular refs. */
function show(value) {
    try {
        if (typeof value === 'string') return JSON.stringify(value);
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

/** Strip control characters so the length check matches what was typed. */
const plain = (text) => String(text || '').replace(/[\u0001-\u001f]/g, '');

/** Our own JID, without the device suffix. */
function selfJid(sock) {
    const raw = sock?.user?.id || sock?.user?.jid;
    if (!raw) return null;
    try {
        return jidNormalizedUser(raw);
    } catch {
        return String(raw).split(':')[0];
    }
}

/**
 * Path B — sock.fetchStatus(), the USync route. Handles the array and object
 * shapes this library has returned across versions.
 */
async function getStatusUsync(sock, jid) {
    if (typeof sock?.fetchStatus !== 'function') {
        return { ok: false, error: 'socket has no fetchStatus()' };
    }
    if (!jid) {
        return { ok: false, error: 'no self JID to query' };
    }
    try {
        const results = await sock.fetchStatus(jid);
        const extracted = extractUsyncStatus(results);
        return { ok: true, text: extracted, raw: results };
    } catch (err) {
        return { ok: false, error: err?.message || String(err) };
    }
}

function extractUsyncStatus(result) {
    if (!result) return '';
    if (typeof result === 'string') return result;

    if (Array.isArray(result)) {
        for (const entry of result) {
            const value = entry?.status?.status ?? entry?.status ?? entry?.[0]?.status;
            if (typeof value === 'string') return value;
        }
        return '';
    }

    const value = result.status?.status ?? result.status;
    return typeof value === 'string' ? value : '';
}

/**
 * Read our own About. The only path that answers in this build is USync via
 * `fetchStatus`, and it must be given the DEVICE-FREE jid — that was the bug.
 */
async function readBack(sock) {
    const rawId = sock?.user?.id || sock?.user?.jid;
    const jid = selfJid(sock);
    log(`─ read-back ─ self=${show(jid)}${rawId !== jid ? ` (from ${show(rawId)})` : ''}`);

    if (!jid) {
        log(`no self JID — cannot read back`);
        return { ok: false, reason: 'the socket has no user id yet' };
    }
    if (typeof sock?.fetchStatus !== 'function') {
        log(`socket has no fetchStatus()`);
        return { ok: false, reason: 'this build has no fetchStatus()' };
    }

    try {
        const result = await sock.fetchStatus(jid);
        const text = extractUsyncStatus(result);
        log(`fetchStatus -> text=${show(text)}`);
        if (!text) log(`  raw: ${show(result)?.slice(0, 240)}`);
        return { ok: true, text };
    } catch (err) {
        log(`fetchStatus FAILED: ${err?.message || err}`);
        return { ok: false, reason: err?.message || 'read-back failed' };
    }
}

const about = {
    name: 'about',
    aliases: ['setabout', 'bio', 'setbio', 'status'],
    description: 'Read or set the About text under your name',
    usage: '.about  |  .about Free to chat  |  .about clear',
    ownerOnly: true,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const reply = extra.reply;
        logged.length = 0;

        log(`════════════════════════════════════════`);
        log(`from ${show(msg?.key?.participant || msg?.key?.remoteJid)} in ${show(extra?.from || msg?.key?.remoteJid)}`);

        if (typeof sock?.updateProfileStatus !== 'function') {
            log(`updateProfileStatus missing from the socket — nothing sent`);
            return reply(
                '❌ *This build of the library has no `updateProfileStatus`.*\n\n' +
                    '_Nothing was sent._',
            );
        }
        const raw = Array.isArray(args) ? args.join(' ') : String(args || '');
        const text = plain(raw).trim();
        log(`args=${show(raw)}  trimmed=${show(text)}`);

        // ── no argument: show what is there now ──────────────────────────────
        if (!text) {
            const current = await readBack(sock);
            if (!current.ok) {
                return reply(
                    `📝 *About*\n\n_Could not read it: ${current.reason}_\n\n` +
                        '*Set it with:* `.about Free to chat`',
                );
            }
            return reply(
                '📝 *About*\n\n' +
                    (current.text ? `_${current.text}_\n\n` : '_Nothing set right now._\n\n') +
                    `*${current.text.length}/${MAX_LEN} chars*`,
            );
        }

        // ── clear ────────────────────────────────────────────────────────────
        const isClear = /^(clear|off|none|remove|delete|-)$/i.test(text);


        if (!isClear && text.length > MAX_LEN) {
            await readBack(sock);
            return reply(
                '❌ *Too long.*\n\n' +
                    `_${text.length} characters, WhatsApp allows ${MAX_LEN}._`,
            );
        }

        const next = isClear ? '' : text;
        log(`sending      : ${show(next)} (${next.length} chars)`);

        // ── read BEFORE, so we can tell "changed" from "was always empty" ─────
        const before = await readBack(sock);
        log(`read BEFORE  : ${before.ok ? show(before.text) : 'failed — ' + before.reason}`);

        // ── write ────────────────────────────────────────────────────────────
        const startedAt = Date.now();
        let sendError = null;
        try {
            await sock.updateProfileStatus(next);
        } catch (err) {
            sendError = err;
        }
        const elapsed = Date.now() - startedAt;
        log(`updateProfileStatus returned after ${elapsed}ms`);

        if (sendError) {
            log(`updateProfileStatus THREW : ${sendError.message}`);
            log(`  stack: ${String(sendError.stack || '').split('\n').slice(1, 3).join(' | ')}`);
            return reply(
                '❌ *The server rejected it.*\n\n' +
                    `_${sendError.message}_\n\n_Nothing was changed._`,
            );
        }
        log(`updateProfileStatus resolved OK`);

        // ── read back and compare ────────────────────────────────────────────
        const after = await readBack(sock);
        log(`read AFTER   : ${after.ok ? show(after.text) : 'failed — ' + after.reason}`);

        if (!after.ok) {
            log(`VERDICT: unconfirmed (read-back failed)`);
            return reply(
                (isClear ? '✅ *About cleared.*\n\n' : `✅ *Sent:*\n_${next}_\n\n`) +
                    '_Could not read it back to confirm — check the console for `[ ABOUT ]`._',
            );
        }

        const matches = isClear ? after.text === '' : after.text === next;
        log(`VERDICT: ${matches ? 'CONFIRMED' : 'MISMATCH'} (sent=${show(next)} stored=${show(after.text)})`);

        if (matches) {
            return reply(
                isClear
                    ? '✅ *About cleared.*\n\n_Read back from the server: empty._'
                    : `✅ *About set and confirmed.*\n\n_${next}_\n\n*${next.length}/${MAX_LEN} chars*`,
            );
        }

        return reply(
            '⚠️ *Sent, but the read-back does not match.*\n\n' +
                `*Sent:* _${next || '(empty)'}_\n` +
                `*Stored:* _${after.text || '(empty)'}_\n\n` +
                '_The write went through but WhatsApp reports something else. ' +
                'Try once more; if it repeats, that text is likely blocked._',
        );
    },
};

module.exports = about;
