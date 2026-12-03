'use strict';

const database = require('../../database');
const stealthMode = require('../../utils/stealthMode');
const statusDebug = require('../../utils/statusDebug');

function statusLine(enabled) {
    const state = enabled ? '🟢 ON' : '🔴 OFF';
    const stealthNote = enabled && stealthMode.isEnabled()
        ? '\n⚠️ Stealth mode is ON, so read receipts are blocked. Use .stealth off to let statuses be marked viewed.'
        : '';
    return `👁️ *AUTO STATUS VIEW*\n━━━━━━━━━━━━\nSTATUS: ${state}${stealthNote}\n━━━━━━━━━━━━`;
}

module.exports = {
    name: 'autostatusview',
    aliases: ['asv', 'viewstatus', 'statusview'],
    category: 'owner',
    description: 'Auto-view WhatsApp statuses',
    usage: '.autostatusview <on/off/get/debug>',
    ownerOnly: true,

    async execute(sock, msg, args = [], extra) {
        try {
            const opt = String(args[0] || '').toLowerCase();
            const enabled = !!database.getBotSetting('autoStatusView');

            if (!opt) {
                return extra.reply(
                    `${statusLine(enabled)}\n` +
                    ` ✧ autostatusview on\n ✧ autostatusview off\n ✧ autostatusview get\n ✧ autostatusview debug`
                );
            }

            if (opt === 'on') {
                database.setBotSetting('autoStatusView', true);
                const stealthNote = stealthMode.isEnabled()
                    ? '\n⚠️ Stealth mode is ON and blocks read receipts. Run .stealth off for statuses to be marked viewed.'
                    : '';
                return extra.reply(`👁️ *Auto Status View turned ON*${stealthNote}`);
            }

            if (opt === 'off') {
                database.setBotSetting('autoStatusView', false);
                return extra.reply('👁️ *Auto Status View turned OFF*');
            }

            if (opt === 'get') {
                return extra.reply(statusLine(enabled));
            }

            if (opt === 'debug') {
                // The view path has two failure points the toggle cannot show:
                // stealth mode blocks read receipts, and a status with no
                // participant JID has nothing to address a receipt to.
                const stealth = stealthMode.isEnabled();
                const viewed = global._sViewedIds?.size ?? 0;
                const reasons = [];
                if (!enabled) reasons.push('toggle OFF');
                if (stealth) reasons.push('stealth mode blocks read receipts');
                return extra.reply(
                    `🔬 *STATUS VIEW DEBUG*\n━━━━━━━━━━━━\n` +
                    `Toggle: *${enabled ? 'ON' : 'OFF'}*\n` +
                    `Stealth: ${stealth ? '⚠️ ON — receives are blocked' : 'off'}\n` +
                    `Viewed ids held: ${viewed}\n` +
                    `Env trace: ${statusDebug.enabled() ? 'ON' : 'OFF (set STATUS_DEBUG=trace)'}\n` +
                    `━━━━━━━━━━━━\n` +
                    (reasons.length ? `⚠️ ${reasons.join('\n⚠️ ')}\n━━━━━━━━━━━━\n` : '') +
                    `_Trace prints [STATUS-DBG] lines for every status, including the ones it skips._`
                );
            }

            return extra.reply('⚠️ Use .autostatusview <on/off/get/debug>');
        } catch (error) {
            await extra.reply(`❌ Error: ${error.message}`);
        }
    },
};
