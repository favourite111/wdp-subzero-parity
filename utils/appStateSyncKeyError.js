'use strict';

const MISSING_APP_STATE_KEY = /myAppStateKey\s*\([^)]*\)\s*not present|app[ -]?state key not present/i;

function missingAppStateSyncKeyMessage(error, action = 'complete this operation') {
  const message = String(error?.message || error || '');
  if (!MISSING_APP_STATE_KEY.test(message)) return null;

  return [
    `❌ Cannot ${action}: this WhatsApp session is missing the app-state sync key referenced by its credentials.`,
    'Restore the complete auth state for this same paired session, including its app-state-sync-key entries, or reconnect/re-pair the bot to obtain fresh keys.',
    'The key cannot be recreated from its ID alone.',
  ].join('\n');
}

module.exports = { missingAppStateSyncKeyMessage };
