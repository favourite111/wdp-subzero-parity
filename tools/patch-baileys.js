#!/usr/bin/env node
/*
 * Patches @whiskeysockets/baileys in place after npm install.
 *
 * Why: phone push notifications go silent while a Baileys session is linked.
 * There are two causes and both have to be fixed.
 *
 *   1. Connect-time presence. Baileys sends <presence type="available"> when
 *      the socket opens unless markOnlineOnConnect is false, and WhatsApp holds
 *      back notifications to the phone while any linked device says it is
 *      available. index.js already passes false, so that half is covered.
 *
 *   2. The untyped presence leak. Upstream bug WhiskeySockets/Baileys#2553,
 *      unmerged fix in #2789. The creds.update listener fires on every partial
 *      credentials update and announces the push name whenever
 *      `creds.me?.name !== name`. Most updates carry no `me`, so name is
 *      undefined, the comparison is always true, the encoder drops the
 *      undefined attribute and a bare <presence/> goes out — which WhatsApp
 *      reads as available. Symptom depends on how much state gets synced,
 *      which is why a restored session (SESSION_ID or pairing code) suffers
 *      and a fresh QR pairing often does not.
 *
 * Why a patch instead of a vendored tarball: a committed .tgz makes npm emit
 * "tarball data for ... (null) seems to be corrupted" on some package-lock
 * states and aborts the install, which kills the host. Patching lib/ after
 * install has no install-time footprint. lib/ is already built in the
 * published package, so there is no compiler step.
 *
 * Runs on postinstall. Never fails the install: if the code does not look
 * like what this expects, it says so and exits 0.
 */
'use strict'

const fs = require('fs')
const path = require('path')

const MARK = 'PATCHED:presence-notifications'

const OLD_GUARD = 'if (creds.me?.name !== name) {'
const OLD_ATTRS = 'attrs: { name: name }'

const NEW_GUARD = [
  `if (name && creds.me?.name !== name) { // ${MARK}`,
  '                // Only announce when the update actually carries a name. Most',
  '                // creds.update events do not, and the old guard let those through',
  '                // as an untyped <presence/>, which WhatsApp reads as available.'
].join('\n            ')

const NEW_ATTRS = `attrs: { name, type: config.markOnlineOnConnect ? 'available' : 'unavailable' }`

function findSocketFile() {
  const candidates = []
  // 1. explicit override wins, useful for testing and for odd layouts
  if (process.env.BAILEYS_SOCKET_PATH) candidates.push(process.env.BAILEYS_SOCKET_PATH)
  // 2. next to this script, when it runs as a lifecycle hook
  try {
    candidates.push(require.resolve('@whiskeysockets/baileys/lib/Socket/socket.js', {
      paths: [process.cwd(), __dirname]
    }))
  } catch {}

  return candidates.find(p => { try { return fs.statSync(p).isFile() } catch { return false } })
}

const file = findSocketFile()

if (!file) {
  // Not fatal: install can run from a directory that is not the app root.
  console.log('[patch-baileys] @whiskeysockets/baileys not found, nothing to patch')
  process.exit(0)
}

let src
try {
  src = fs.readFileSync(file, 'utf8')
} catch (err) {
  console.log('[patch-baileys] could not read ' + file + ': ' + err.message)
  process.exit(0)
}

if (src.includes(MARK)) {
  console.log('[patch-baileys] already patched, skipping')
  process.exit(0)
}

if (!src.includes(OLD_GUARD) || !src.includes(OLD_ATTRS)) {
  console.log('[patch-baileys] unrecognised baileys build at ' + file)
  console.log('[patch-baileys] expected guard: ' + OLD_GUARD)
  console.log('[patch-baileys] expected attrs: ' + OLD_ATTRS)
  console.log('[patch-baileys] left untouched — notifications may stay silent')
  process.exit(0)
}

const patched = src
  .replace(OLD_GUARD, NEW_GUARD)
  .replace(OLD_ATTRS, NEW_ATTRS)

// Refuse to write anything that will not parse. The file is ESM, so this has
// to go through node --check on a .mjs temp file rather than new Function.
const os = require('os')
const { execFileSync } = require('child_process')
const tmp = path.join(os.tmpdir(), 'patch-baileys-check-' + process.pid + '.mjs')

try {
  fs.writeFileSync(tmp, patched)
  execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' })
} catch (err) {
  const detail = err.stderr ? String(err.stderr).trim().split('\n').slice(-3).join(' | ') : err.message
  console.log('[patch-baileys] patched output failed to parse, not writing: ' + detail)
  try { fs.unlinkSync(tmp) } catch {}
  process.exit(0)
}
try { fs.unlinkSync(tmp) } catch {}

try {
  fs.writeFileSync(file, patched)
  console.log('[patch-baileys] applied presence fix to ' + file)
} catch (err) {
  console.log('[patch-baileys] could not write ' + file + ': ' + err.message)
}
