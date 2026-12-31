// Stands in for the pinned bridge.js: the same stdout events and exit codes, driven by files beside it.
// Every value is invented. The sentinel lines must never reach a log or a file of the runtime.
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { syntheticCreds } from './creds.mjs'
import { numberRecords } from './number-records.mjs'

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

// The gate's one place in the inbound loop, and the bridge's send route. A closed bridge keeps nothing itself.
// biome-ignore lint/correctness/noUnusedVariables: the line that the gate inserts reads it.
const sock = { user: { id: '1234567890:7@s.whatsapp.net' }, authState: { keys: numberRecords(session) } }
// The loop keeps the pinned bridge's indentation: the gate looks for this exact line.
// prettier-ignore
// biome-ignore lint/correctness/noUnusedFunctionParameters: the line that the gate inserts reads `type`.
function inbound({ type, messages }) {
  for (const msg of messages) {
      if (!msg.message) continue;
  }
}

if (!pairOnly) {
  createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      const allowed = request.headers.authorization === 'Bearer ' + process.env.HERMES_WHATSAPP_BRIDGE_TOKEN
      if (!allowed) return response.writeHead(401).end('{}')
      // The pinned bridge's group metadata: what `group.json` holds, or no participant.
      if (request.method === 'GET' && request.url.startsWith('/chat/')) {
        const path = join(home, 'group.json')
        const known = existsSync(path) ? readFileSync(path, 'utf8') : '{"participants":[]}'
        return response.writeHead(200).end(known)
      }
      appendFileSync(join(home, 'sent.log'), body + '\n')
      // `send` names a fault: no answer at all, or an error after the message may have left.
      const fault = existsSync(join(home, 'send')) ? readFileSync(join(home, 'send'), 'utf8') : ''
      if (fault === 'hang') return
      if (fault === 'drop') return response.socket.destroy()
      response.writeHead(fault === 'error' ? 500 : 200).end(JSON.stringify({ success: fault === '' }))
    })
  }).listen(Number(value('port')), '127.0.0.1')

  const receive = () =>
    setInterval(() => {
      const path = join(home, 'inbox.json')
      if (!existsSync(path)) return
      const batch = JSON.parse(readFileSync(path, 'utf8'))
      rmSync(path)
      inbound(batch)
    }, 10)
  // A real connection hands nothing over before the event loop runs. Without this, a process that the machine pauses
  // during its start reads a test's message before the runtime's first list, and the gate drops it.
  if (process.send) process.once('message', receive)
  else receive()
}

setInterval(() => {
  const path = join(home, 'trigger')
  if (!existsSync(path)) return
  const trigger = readFileSync(path, 'utf8')
  if (trigger === '') return // created and not written yet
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
