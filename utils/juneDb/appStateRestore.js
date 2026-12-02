'use strict';

/**
 * App-state restore — the other half of the static-blob contract.
 *
 * The Session Server serves the creds blob at GET /session/<handle>. Creds alone
 * are enough to send and receive messages, but NOT enough for anything that
 * writes app state. Baileys throws on the first such call:
 *
 *   Boom: myAppStateKey (<id>) not present   [Socket/chats.js appPatch()]
 *
 * because `creds.myAppStateKeyId` is only a POINTER to a key row that lives in
 * the auth store. The key itself arrives from WhatsApp once (APP_STATE_SYNC_KEY_SHARE
 * → process-message.js) and cannot be derived from the ID. Restoring creds without
 * it leaves every archive/pin/mute/star/label/mark-unread call dead, which is what
 * utils/appStateSyncKeyError.js exists to apologise for.
 *
 * The Session Server stores those rows separately (june_keys) and serves them at
 * GET /session/<handle>/keys. This module fetches them and folds them into the
 * snapshot that restoreSnapshotIntoSQLite() already knows how to write.
 *
 * Contract rules this module must obey:
 *   1. NEVER fail the restore because keys are unavailable. A bot that can send
 *      messages is strictly better than a bot that cannot boot.
 *   2. An empty key list is NORMAL — the account was over its app-state budget,
 *      or the handle predates the feature. Treat it exactly like today's behaviour.
 *   3. The blob wins for creds. Keys are additive; we never touch the creds row.
 *   4. All-or-nothing on our side too: app-state-sync-key without the matching
 *      app-state-sync-version is worse than neither ("Invalid patch mac"), so if
 *      the response is malformed we drop the whole set rather than half of it.
 */

const DEFAULT_TIMEOUT_MS = 15000;
const APP_STATE_TYPES = new Set(['app-state-sync-key', 'app-state-sync-version']);

// ─── Colour helpers (no dependency; matches the bot's console style) ─────────
// Disabled when stdout is not a TTY or NO_COLOR is set, so piped/panel logs stay clean.
const supportsColor = Boolean(
  process.stdout && process.stdout.isTTY && !process.env.NO_COLOR
);
const paint = (code) => (s) => (supportsColor ? `\u001b[${code}m${s}\u001b[0m` : String(s));
const dim = paint('2');
const green = paint('32');
const yellow = paint('33');
const cyan = paint('36');

const TAG = dim('[app-state]');

// ─── Config ────────────────────────────────────────────────────────────────

/** Set JUNE_APP_STATE_RESTORE=0 to disable the extra fetch without a redeploy. */
function isRestoreEnabled() {
    const v = String(process.env.JUNE_APP_STATE_RESTORE ?? '1').trim().toLowerCase();
    return !['0', 'false', 'off', 'no'].includes(v);
}

function getTimeoutMs() {
    const n = parseInt(process.env.JUNE_APP_STATE_TIMEOUT_MS, 10);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

// ─── Response validation ───────────────────────────────────────────────────

/**
 * Validate a /keys response. Returns { keys } on success, or { reason } when the
 * payload cannot be trusted — in which case the caller restores creds only.
 *
 * Accepts both { keys: [...] } (this server) and a bare array (older/newer shapes).
 */
function parseKeysResponse(payload) {
    if (payload == null) return { reason: 'empty response' };
    const list = Array.isArray(payload) ? payload : payload.keys;
    if (!Array.isArray(list)) return { reason: 'no keys array in response' };

    const rows = [];
    for (const row of list) {
        if (!row || typeof row !== 'object') return { reason: 'non-object row' };
        if (!APP_STATE_TYPES.has(row.type)) continue;          // ignore anything else
        if (typeof row.id !== 'string' || !row.id) return { reason: 'row without id' };
        if (typeof row.value !== 'string') return { reason: 'row without value string' };
        try {
            JSON.parse(row.value);
        } catch (_) {
            return { reason: `row ${row.type}/${row.id} is not valid JSON` };
        }
        rows.push({ type: row.type, id: row.id, value: row.value });
    }

    // All-or-nothing: a key with no version state produces "Invalid patch mac".
    const hasKey = rows.some((r) => r.type === 'app-state-sync-key');
    const hasVersion = rows.some((r) => r.type === 'app-state-sync-version');
    if (hasKey !== hasVersion) {
        return { reason: 'incomplete set (key without version state, or vice versa)' };
    }
    return { keys: rows };
}

// ─── Fetch ─────────────────────────────────────────────────────────────────

/**
 * Fetch app-state rows for a handle. Never throws — every failure is returned as
 * { keys: [], reason } so the caller can restore creds and carry on.
 *
 * @returns {Promise<{keys: Array, reason?: string, disabled?: boolean}>}
 */
async function fetchAppStateKeys({ serverUrl, handle, timeoutMs = getTimeoutMs(), fetchImpl = fetch }) {
    if (!isRestoreEnabled()) return { keys: [], reason: 'disabled by JUNE_APP_STATE_RESTORE', disabled: true };
    if (!serverUrl || !handle) return { keys: [], reason: 'no server url or handle' };

    const url = `${String(serverUrl).replace(/\/+$/, '')}/session/${encodeURIComponent(handle)}/keys`;
    let response;
    try {
        response = await fetchImpl(url, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err) {
        return { keys: [], reason: `unreachable: ${err.message}` };
    }

    // 404 = old server or unknown handle; 503 = no storage. Both mean "creds only".
    if (response.status === 404) return { keys: [], reason: 'endpoint not available (old server?)' };
    if (!response.ok) return { keys: [], reason: `HTTP ${response.status}` };

    let payload;
    try {
        payload = await response.json();
    } catch (_) {
        return { keys: [], reason: 'response was not JSON' };
    }

    const parsed = parseKeysResponse(payload);
    if (parsed.reason) return { keys: [], reason: parsed.reason };

    // Server may also say appState:"none"; that is the same as an empty list.
    return { keys: parsed.keys, reason: parsed.keys.length ? undefined : 'none stored (over budget or old handle)' };
}

// ─── Snapshot merge ────────────────────────────────────────────────────────

/**
 * Fold app-state rows into a snapshot produced by filesToSnapshot().
 *
 * Deterministic for the SQLite primary key (type, id): the fetched rows replace
 * any same-(type,id) row and everything else is preserved untouched.
 *
 * @param {{creds:Array, keys:Array, meta:Array}} snapshot
 * @param {Array<{type:string,id:string,value:string}>} keys
 * @returns {{snapshot: object, added: number, replaced: number}} a NEW snapshot
 */
function mergeKeysIntoSnapshot(snapshot, keys) {
    const base = {
        creds: Array.isArray(snapshot?.creds) ? snapshot.creds : [],
        keys: Array.isArray(snapshot?.keys) ? snapshot.keys : [],
        meta: Array.isArray(snapshot?.meta) ? snapshot.meta : [],
    };
    if (!Array.isArray(keys) || keys.length === 0) return { snapshot: base, added: 0, replaced: 0 };

    const now = Date.now();
    const byId = new Map();
    for (const row of base.keys) byId.set(`${row.type}\u0000${row.id}`, row);

    let added = 0, replaced = 0;
    for (const row of keys) {
        const k = `${row.type}\u0000${row.id}`;
        if (byId.has(k)) replaced++;
        else added++;
        byId.set(k, { type: row.type, id: row.id, value: row.value, updated_at: now });
    }

    return { snapshot: { ...base, keys: [...byId.values()] }, added, replaced };
}

// ─── Reporting ─────────────────────────────────────────────────────────────

/** One concise line, only when there is something to say. */
function logResult({ keys, reason }, { handle, enabled = true } = {}) {
    const h = String(handle || '').slice(0, 7) + '…';   // JUNE-X~ab12cd → JUNE-X~…
    if (!enabled) return;
    if (keys && keys.length) {
        const keyCount = keys.filter((k) => k.type === 'app-state-sync-key').length;
        const verCount = keys.length - keyCount;
        console.log(`${TAG} ${green('restored')} ${keys.length} rows (${keyCount} key, ${verCount} version) for ${cyan(h)}`);
        return;
    }
    // Silence the boring cases: endpoint missing is expected on older servers.
    if (reason && /none stored|endpoint not available/.test(reason)) {
        console.log(`${TAG} ${dim(`creds only (${reason})`)}`);
        return;
    }
    console.log(`${TAG} ${yellow('skipped')} ${dim(`— ${reason || 'no rows'}`)}`);
}

module.exports = {
    APP_STATE_TYPES,
    isRestoreEnabled,
    getTimeoutMs,
    parseKeysResponse,
    fetchAppStateKeys,
    mergeKeysIntoSnapshot,
    logResult,
};
