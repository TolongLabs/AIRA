// Stands in for Baileys under the real pinned bridge.js. It opens no connection. It offers messages that a closed
// bridge must reject, and records any download or send. Every id is invented.
import { EventEmitter } from 'node:events'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { syntheticCreds } from './creds.mjs'

// Control files sit beside the session: the bundle directory must stay as it was hashed.
const home = join(dirname(process.argv[process.argv.indexOf('--session') + 1]), 'control')
const record = (line) => appendFileSync(join(home, 'calls.log'), line + '\n')
const own = '1234567890'
let session

export const proto = { DeviceProps: { PlatformType: { CHROME: 1 } } }
export const DisconnectReason = { loggedOut: 401 }
export const S_WHATSAPP_NET = '@s.whatsapp.net'
export const Curve = {}
const unused = () => {
  throw new Error('not faked')
}
export const aesEncryptGCM = unused
export const hkdf = unused
export const sha256 = unused
export const hmacSign = unused
export const bytesToCrockford = unused
export const getBinaryNodeChild = unused
export const getBinaryNodeChildBuffer = unused
export const getBinaryNodeChildString = unused
export const getAggregateVotesInPollMessage = () => []
export const decryptPollVote = unused
export const getKeyAuthor = () => ''
export const jidNormalizedUser = (id) => String(id ?? '').replace(/:.*@/, '@')
export const fetchLatestBaileysVersion = async () => ({ version: [2, 0, 0] })
export const downloadMediaMessage = async () => {
  record('download')
  return Buffer.from('fixture')
}
export async function useMultiFileAuthState(dir) {
  session = dir
  return {
    state: { creds: {} },
    saveCreds: () => writeFileSync(join(session, 'creds.json'), JSON.stringify(syntheticCreds()))
  }
}

const media = (caption) => ({ imageMessage: { caption, mimetype: 'image/jpeg' } })
const incoming = (remoteJid, extra = {}) => ({
  key: { remoteJid, fromMe: false, id: 'fixture-' + Math.random().toString(16).slice(2), ...extra },
  message: media('sentinel-text'),
  messageTimestamp: Math.floor(Date.now() / 1000)
})

export function makeWASocket() {
  const ev = new EventEmitter()
  const socket = {
    ev,
    ws: new EventEmitter(),
    user: { id: own + ':3@s.whatsapp.net', name: 'sentinel-name' },
    sendMessage: async () => {
      record('send')
      return {}
    },
    readMessages: async () => record('read'),
    sendReceipt: async () => record('receipt'),
    sendReceipts: async () => record('receipt'),
    sendPresenceUpdate: async () => record('presence'),
    updateMediaMessage: unused,
    groupMetadata: unused
  }
  writeFileSync(join(home, 'started.json'), JSON.stringify({ args: process.argv.slice(2), env: process.env }))
  const pairOnly = process.argv.includes('--pair-only')
  const open = () => {
    ev.emit('creds.update', {})
    ev.emit('connection.update', { connection: 'open' })
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        incoming('12345678@s.whatsapp.net'),
        incoming('123456789012@g.us', { participant: '123456@s.whatsapp.net' }),
        incoming('status@broadcast', { participant: '12345@s.whatsapp.net' }),
        incoming('12345678@s.whatsapp.net', { fromMe: true }),
        incoming(own + '@s.whatsapp.net', { fromMe: true })
      ]
    })
    // The handler is asynchronous and nothing reports its end.
    setTimeout(() => writeFileSync(join(home, pairOnly ? 'offered-pair' : 'offered-run'), ''), 200)
  }
  setTimeout(() => {
    if (!pairOnly) return open()
    ev.emit('connection.update', { qr: 'placeholder-pairing-payload' })
    const timer = setInterval(() => {
      if (!existsSync(join(home, 'scan'))) return
      clearInterval(timer)
      open()
    }, 20)
  }, 10)
  return socket
}
