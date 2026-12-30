// Stands in for the pinned bridge.js: the same stdout events and exit codes, driven by files beside it.
// Every value is invented. The sentinel lines must never reach a log or a file of the runtime.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { syntheticCreds } from './creds.mjs'

const args = process.argv.slice(2)
const value = (name) => args[args.indexOf('--' + name) + 1]
const pairOnly = args.includes('--pair-only')
const session = value('session')
// Control files sit beside the session: the bundle directory must stay as it was hashed.
const home = join(dirname(session), 'control')
const emit = (event) => process.stdout.write(JSON.stringify({ ts: Date.now(), ...event }) + '\n')
const account = () => (existsSync(join(home, 'account')) ? readFileSync(join(home, 'account'), 'utf8') : '1234567890')
// A test may name the whole identity, as the library reports it.
const identity = () =>
  existsSync(join(home, 'identity')) ? readFileSync(join(home, 'identity'), 'utf8') : account() + ':7@s.whatsapp.net'
const connected = () => emit({ event: 'connected', user: { id: identity(), name: 'sentinel-name' } })

writeFileSync(join(home, 'started.tmp'), JSON.stringify({ pid: process.pid, args, env: process.env, pairOnly }))
renameSync(join(home, 'started.tmp'), join(home, 'started.json'))

process.stdout.write('sentinel-secret 1234567@s.whatsapp.net\n')
process.stderr.write('sentinel-secret on stderr\n')
emit({ event: 'ignored', reason: 'allowlist_mismatch', chatId: '1234567@s.whatsapp.net' })
process.stdout.write('x'.repeat(70_000) + '\n')
emit({ event: 'started', session })
if (pairOnly) emit({ event: 'qr', qr: 'placeholder-pairing-payload' })
else if (!existsSync(join(home, 'mute'))) {
  connected()
  // The connection is gone again before the runtime can report it.
  if (existsSync(join(home, 'flap'))) emit({ event: 'disconnected', reason: 408 })
}

setInterval(() => {
  const path = join(home, 'trigger')
  if (!existsSync(path)) return
  const trigger = readFileSync(path, 'utf8')
  rmSync(path)
  if (trigger === 'scan') {
    writeFileSync(join(session, 'creds.json'), JSON.stringify({ ...syntheticCreds(), sentinel: 'sentinel-secret' }))
    connected()
    process.exit(0)
  }
  if (trigger === 'scanned') {
    writeFileSync(join(session, 'creds.json'), JSON.stringify(syntheticCreds()))
    connected()
  }
  if (trigger === 'scanned-and-gone') {
    writeFileSync(join(session, 'creds.json'), JSON.stringify(syntheticCreds()))
    connected()
    emit({ event: 'disconnected', reason: 408 })
  }
  if (trigger === 'connect-and-die') {
    connected()
    setTimeout(() => process.exit(1), 100)
  }
  if (trigger === 'crash') process.exit(1)
  if (trigger === 'passkey') process.exit(78)
  if (trigger === 'logout') {
    emit({ event: 'error', error: 'logged_out', reason: 401 })
    process.exit(1)
  }
  if (trigger === 'reconnect') connected()
  if (trigger === 'disconnect') emit({ event: 'disconnected', reason: 408 })
  if (trigger === 'stubborn') process.on('SIGTERM', () => {})
}, 10)
