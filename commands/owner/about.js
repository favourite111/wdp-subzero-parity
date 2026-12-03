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
 * device. WhatsApp Web writes it the same way.
 *
 * ── The read-back ──────────────────────────────────────────────────────────
 *
 * `fetchStatus` returns the stored value, so a set is followed by a read. If
 * the text that comes back doesn't match what was sent, the command says so
 * instead of claiming success. A write nobody verified is how .favchat ended
 * up reporting success while doing nothing.
 *
 * Limits: WhatsApp caps About at 139 characters. Enforced before sending.
 */

const MAX_LEN = 139;

/** Strip colour codes so the length check matches what the user typed. */
const plain = (text) => String(text || '').replace(/[\u0001-\u001f]/g, '');

/**
 * fetchStatus returns different shapes across Baileys versions. Pull the
 * string out without caring which one this build uses.
 */
function extractStatus(result) {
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

/** Read our own About back from the server. Never throws. */
async function readBack(sock) {
    try {
        const me = sock?.user?.id;
        if (!me) return { ok: false, reason: 'the socket has no user id yet' };
        const result = await sock.fetchStatus(me);
        const text = extractStatus(result);
        return { ok: true, text };
    } catch (err) {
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

        if (typeof sock?.updateProfileStatus !== 'function') {
            return reply(
                '❌ *This build of the library has no `updateProfileStatus`.*\n\n' +
                    '_Nothing was sent. Ask for the SDK to be updated._',
            );
        }

        const raw = Array.isArray(args) ? args.join(' ') : String(args || '');
        const text = plain(raw).trim();

        // ── no argument: show what is there now ──────────────────────────────
        if (!text) {
            const current = await readBack(sock);
            if (!current.ok) {
                return reply(
                    '📝 *About*\n\n' +
                        `_Could not read the current text: ${current.reason}_\n\n` +
                        '*Set it with:* `.about Free to chat`',
                );
            }
            if (!current.text) {
                return reply(
                    '📝 *About*\n\n' +
                        '_Nothing set right now._\n\n' +
                        '*Set it with:* `.about Free to chat`',
                );
            }
            return reply(
                '📝 *About*\n\n' +
                    `_${current.text}_\n\n` +
                    `*${current.text.length}/${MAX_LEN} characters*`,
            );
        }

        // ── clear ────────────────────────────────────────────────────────────
        const isClear = /^(clear|off|none|remove|delete|-)$/i.test(text);

        // ── length guard ─────────────────────────────────────────────────────
        if (!isClear && text.length > MAX_LEN) {
            return reply(
                '❌ *Too long.*\n\n' +
                    `_${text.length} characters, WhatsApp allows ${MAX_LEN}._\n` +
                    `_Trim ${text.length - MAX_LEN} and try again._`,
            );
        }

        const next = isClear ? '' : text;

        // ── write ────────────────────────────────────────────────────────────
        try {
            await sock.updateProfileStatus(next);
        } catch (err) {
            return reply(
                '❌ *The server rejected it.*\n\n' +
                    `_${err?.message || 'unknown error'}_\n\n` +
                    '_Nothing was changed._',
            );
        }

        // ── read back and compare ────────────────────────────────────────────
        const after = await readBack(sock);

        if (!after.ok) {
            return reply(
                isClear
                    ? '✅ *About cleared.*\n\n_(Could not read it back to confirm.)_'
                    : `✅ *About set to:*\n_${next}_\n\n_(Could not read it back to confirm.)_`,
            );
        }

        const matches = isClear ? after.text === '' : after.text === next;

        if (matches) {
            return reply(
                isClear
                    ? '✅ *About cleared.*\n\n_Read back from the server: empty._'
                    : `✅ *About set and confirmed.*\n\n_${next}_\n\n` +
                          `*${next.length}/${MAX_LEN} characters*`,
            );
        }

        // The server accepted the call but stored something else. Say so.
        return reply(
            '⚠️ *Sent, but the read-back does not match.*\n\n' +
                `*Sent:* _${next || '(empty)'}_\n` +
                `*Stored:* _${after.text || '(empty)'}_\n\n` +
                '_The write went through but WhatsApp did not keep it as sent. ' +
                'Try once more; if it repeats, that text is likely blocked._',
        );
    },
};

module.exports = about;
