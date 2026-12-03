/**
 * about — the text under your name (WhatsApp Web calls it "About").
 *
 *   .about                → read the current one back
 *   .about Free to chat   → set it
 *   .about clear          → remove it
 *
 * ── Why this is safe (unlike .favchat) ─────────────────────────────────────
 *
 * This is a plain IQ stanza:
 *
 *   <iq type="set" xmlns="status" to="s.whatsapp.net">
 *     <status>Free to chat</status>
 *   </iq>
 *
 * No collection, no version, no LT hash. It is not app state, so the
 * APP_STATE_UNSYNCED_ALLOWED hazard does not apply and it cannot unlink a
 * device.
 *
 * ── The read-back, and why it is loud ──────────────────────────────────────
 *
 * Field result on 2026-12-03: the set reported success but the read-back came
 * back EMPTY, so the command warned that the text did not stick. Two candidate
 * explanations, and they need different fixes:
 *
 *   1. `fetchStatus` uses USync, which is built to look up OTHER users.
 *      Querying your own JID may simply return nothing.
 *   2. The write really did not take.
 *
 * So this version reads back two ways and logs both:
 *
 *   A. a direct `<iq xmlns="status" type="get">` — what WhatsApp Web issues
 *   B. `sock.fetchStatus(ourJid)` — the USync path
 *
 * Every step is tagged `[ ABOUT ]` on the console. Whichever path returns the
 * text is the one that works, and the log proves which. The chat reply stays
 * short and points at the console.
 */

const { jidNormalizedUser } = (() => {
    try {
        return require('@whiskeysockets/baileys');
    } catch {
        return { jidNormalizedUser: (j) => (j || '').split(':')[0] };
    }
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
 * Path A — a direct status query, the way WhatsApp Web asks for its own About.
 * Returns { ok, text, raw, error }.
 */
async function getStatusDirect(sock) {
    if (typeof sock?.query !== 'function') {
        return { ok: false, error: 'socket has no query()' };
    }
    try {
        const result = await sock.query({
            tag: 'iq',
            attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'status' },
            content: [{ tag: 'status', attrs: {} }],
        });
        const node = findStatusNode(result);
        const text = node ? String(node.content ?? '') : '';
        return { ok: true, text, raw: result };
    } catch (err) {
        return { ok: false, error: err?.message || String(err) };
    }
}

/** Dig the <status> node out of whatever shape query() returned. */
function findStatusNode(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.tag === 'status') return node;
    const content = node.content;
    if (Array.isArray(content)) {
        for (const child of content) {
            const found = findStatusNode(child);
            if (found) return found;
        }
    }
    return null;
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
 * Read our own About by every method available. Logs each attempt so the
 * console shows exactly what the server said.
 */
async function readBack(sock) {
    const jid = selfJid(sock);
    log(`─ read-back ─ socket.user=${show(sock?.user)} self=${show(jid)}`);

    const direct = await getStatusDirect(sock);
    log(
        direct.ok
            ? `A direct  text=${show(direct.text)}`
            : `A direct  FAILED: ${direct.error}`,
    );
    if (direct.ok) log(`  raw A: ${show(direct.raw)?.slice(0, 240)}`);

    const usync = await getStatusUsync(sock, jid);
    log(
        usync.ok
            ? `B usync   text=${show(usync.text)}`
            : `B usync   FAILED: ${usync.error}`,
    );
    if (usync.ok) log(`  raw B: ${show(usync.raw)?.slice(0, 240)}`);

    // Prefer whichever path actually produced text.
    if (direct.ok && direct.text) {
        log(`→ path A returned text`);
        return { ok: true, text: direct.text, via: 'direct' };
    }
    if (usync.ok && usync.text) {
        log(`→ path B returned text`);
        return { ok: true, text: usync.text, via: 'usync' };
    }
    if (direct.ok || usync.ok) {
        log(`→ both read empty`);
        return { ok: true, text: '', via: 'both-empty' };
    }
    log(`→ every read path failed`);
    return { ok: false, reason: direct.error || usync.error || 'no read path' };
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
                    `*Read via:* ${current.via}  ·  *${current.text.length}/${MAX_LEN} chars*`,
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
                (isClear
                    ? '✅ *About cleared.*\n\n_Read back: empty._'
                    : `✅ *About set and confirmed.*\n\n_${next}_\n\n*${next.length}/${MAX_LEN} chars*`) +
                    `\n\n_Read via: ${after.via}_`,
            );
        }

        // Report the mismatch, and say plainly what the log showed.
        const pathNote =
            after.via === 'both-empty'
                ? '_Both read paths returned empty. The console log says whether that is_ ' +
                  '_because the write did not take, or because this library cannot read_ ' +
                  '_your own About at all._'
                : '_The read-back works, so the stored text really is different._';

        return reply(
            '⚠️ *Sent, but the read-back does not match.*\n\n' +
                `*Sent:* _${next || '(empty)'}_\n` +
                `*Stored:* _${after.text || '(empty)'}_\n` +
                `*Read via:* ${after.via}\n\n` +
                pathNote +
                '\n\n_Console has `[ ABOUT ]` lines for every step._',
        );
    },
};

module.exports = about;
