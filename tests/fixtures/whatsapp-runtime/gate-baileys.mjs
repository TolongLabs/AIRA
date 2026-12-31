// Stands in for Baileys under the patched pinned bridge.js. It opens no connection. It emits what the test drops
// into `inbox/`, and records every socket call a closed bridge must never make. Every id is invented.
import { EventEmitter } from 'node:events'
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { numberRecords } from './number-records.mjs'

const home = fileURLToPath(new URL('.', import.meta.url))
const record = (line) => appendFileSync(join(home, 'calls.log'), line + '\n')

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
  return {
    state: { creds: {}, keys: numberRecords(dir) },
    saveCreds: () => writeFileSync(join(dir, 'creds.json'), '{}')
  }
}

/** `explode` names a field whose getter throws, to fault the gate from inside. */
function revive(message) {
  if (!message.explode) return message
  Object.defineProperty(message, message.explode, {
    get: () => {
      throw new Error('fixture fault')
    }
  })
  return message
}

export function makeWASocket({ auth }) {
  const ev = new EventEmitter()
  const socket = {
    ev,
    authState: auth,
    ws: new EventEmitter(),
    user: { id: '12345678901:3@s.whatsapp.net', lid: '123456789012:3@lid', name: 'fixture' },
    sendMessage: async () => {
      record('send')
      return {}
    },
    readMessages: async () => record('read'),
    sendReceipt: async () => record('receipt'),
    sendPresenceUpdate: async () => record('presence'),
    updateMediaMessage: async () => record('update-media'),
    groupMetadata: async () => record('group-metadata')
  }
  const inbox = join(home, 'inbox')
  setTimeout(() => {
    ev.emit('creds.update', {})
    ev.emit('connection.update', { connection: 'open' })
    setInterval(() => {
      if (!existsSync(inbox)) return
      for (const name of readdirSync(inbox).filter((file) => file.endsWith('.json'))) {
        const { event, type, messages } = JSON.parse(readFileSync(join(inbox, name), 'utf8'))
        rmSync(join(inbox, name))
        ev.emit(event, { type, messages: messages.map(revive) })
        // The handler is asynchronous and nothing reports its end.
        setTimeout(() => writeFileSync(join(home, name + '.done'), ''), 100)
      }
    }, 20)
    writeFileSync(join(home, 'ready'), '')
  }, 10)
  return socket
}
