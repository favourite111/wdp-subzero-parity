# SubZero → .wdp connection-flow parity

`.wdp` (June-X Ultra) now boots, authenticates, pairs and reconnects **exactly the way
SubZero does**. This file maps each SubZero behaviour to where it lives here.

Source of truth: `favourite111/Sub-` @ `main` (`4e3bf48`).

## 1. Boot order — identical

| Step | SubZero (`index.js`) | Here |
|---|---|---|
| config/env load | `require("./config.js")` → dotenv | `dotenv` at top of `index.js` |
| session dir | `./session` | `utils/subzeroAuth.js` → `SESSION_DIR` = `<cwd>/session` |
| prepare session | `await prepareSession()` | `main()` → `prepareSession()` |
| fixed pause | `await delay(3000)` | `main()` → `await delay(3000)` |
| build socket | `connectSocket()` | `connectSocket()` |
| keep-alive server | `server.listen(PORT)` at module load | unchanged (`startKeepAliveServer()`) |

## 2. Session source policy — identical

`prepareSession()` (`utils/subzeroAuth.js`):

1. no `SESSION_ID` → `validateSession()`; valid local creds win, nothing else happens
2. `SESSION_ID` set + valid local creds → **local wins, server is never contacted**
3. `SESSION_ID` set + no/invalid local creds → `GET <server>/session/<handle>`
   → `base64 → gunzip → JSON` → `session/creds.json`
4. `await delay(2000)` → re-validate → `await delay(1000)`

`validateSession()` requires `creds.json` to contain `noiseKey`, `signedIdentityKey`,
`signedPreKey` and **not** be `registered: false`. If it is unregistered the whole
`session/` directory is deleted, exactly like SubZero.

## 3. Auth state — identical

```js
const { state, saveCreds } = await useMultiFileAuthState(subzeroAuth.SESSION_DIR)
sock.ev.on('creds.update', onCredsUpdate)   // → saveCreds()
```

No SQLite store, no session-server snapshot, no file→SQLite migration, no auth mirror
on the connect path. Those `.wdp` modules still exist but are not wired in.

## 4. Socket configuration — identical

| Option | SubZero | Here |
|---|---|---|
| `browser` | `Browsers.macOS("Chrome")` | `Browsers.macOS('Chrome')` |
| `logger` | `pino({level:"silent"})` | same |
| `auth.keys` | `makeCacheableSignalKeyStore(state.keys, pino({level:"fatal"}).child({level:"fatal"}))` | same |
| `markOnlineOnConnect` | `!stealthEnabled` | same |
| `generateHighQualityLinkPreview` | `true` | `true` |
| `syncFullHistory` | `false` | `false` |
| `defaultQueryTimeoutMs` | `60000` | `60000` |
| `connectTimeoutMs` | `60000` | `60000` |
| `keepAliveIntervalMs` | `10000` | `10000` |
| WA version | `resolveWaWebVersion()` (3-tier, 6 h TTL, 405 bust) | same, in `subzeroAuth.js` |

> SubZero passes the resolved version as `waVersion`; Baileys 7 reads `version`.
> Both keys are supplied here, so the live version is honoured **and** the config
> shape matches SubZero.

## 5. Pairing code — identical

* `usePairingCode = !process.argv.includes("--qr-code")`
* fires only when `state.creds.registered !== true`
* number sources, in order: `PAIRING_NUMBER` → TTY readline prompt → owner/fallback
  (`263719647303` as the last resort, same literal as SubZero)
* digits stripped, then validated (`awesome-phonenumber`; shape-check fallback)
* invalid number → log `Invalid phone number format` + `process.exit(1)`
* **`setTimeout(..., 3000)`** after socket creation
* `sock.requestPairingCode(number)` → `XXXX-XXXX` → green console banner
* on failure: wipe `./session`, `delay(3000)`, `connectSocket()`, max 3 attempts
* `--mobile` throws `Cannot use pairing code with mobile api`

## 6. QR — identical

`--qr-code` only. `qrcode.toString(qr, { type: 'terminal', small: true })` for every
distinct ref.

## 7. Connection lifecycle — identical

| Event | Behaviour |
|---|---|
| `open` | reset close counter → `SubZero Bot connected successfully!` → `Connected to => <jid>` → greeting |
| `close` 401 / `loggedOut` | **`rmSync("./session", {recursive:true, force:true})`** → `delay(3000)` → `connectSocket()` |
| `close` 405 | drop the cached WA Web version, then back off |
| `close` other | `min(5000 × 1.6^(n-1), 60000)` ms, then `connectSocket()` |
| logs | SubZero's `DISCONNECT_REASONS` table verbatim |

## 8. Console format — identical

`utils/subzeroAuth.js#printLog()` reproduces SubZero's `utils/print.js`:

```
[HH:MM:SS] ✅ message      (info 💡 / success ✅ / warning ⚠️ / error ❌ / connection 🔌)
```

with the same colour map, emoji map and timezone default (`Africa/Harare`).

## 9. Deliberately unchanged (.wdp runtime, not connection flow)

* message pipeline / command handler / status automations
* `database.js` SQLite store for **bot data** (settings, warnings, notes…)
* dashboard, health endpoint, disk manager, quarantine sweeper
* `checkAndHandleSessionFormat()` (rejects retired `JUNE-MD:~`-style IDs)
* `utils/juneDb/*` modules remain on disk but no longer participate in login

## 10. Removed from the connect path

`getLoginMethod()` (login menu) · `connectViaSessionServer()` · `downloadSessionData()`
· `restoreSessionFromDB()` · `requestPairingCode()` (replaced) · `renderQr()` (replaced)
· `checkSessionIntegrityAndClean()` · `useSQLiteAuthState()` · `validateSQLiteAuth()`
· `finalizePendingFileMigration()` · remote auth mirror restore.
