// The journey's WhatsApp library, installed in the published bundle in place of Baileys, under the real pinned
// bridge.js. It opens no connection. The journey drives it over files in the container's own /tmp. All ids are invented.
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const home = '/tmp/journey'
mkdirSync(home, { recursive: true })
const at = (name) => join(home, name)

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
export const downloadMediaMessage = async () => Buffer.from('fixture')

// Credentials of the stored form. Every "key" is zeros built here.
const zeros = (length) => ({ type: 'Buffer', data: Buffer.alloc(length).toString('base64') })
const pair = () => ({ private: zeros(32), public: zeros(32) })
const creds = {
  noiseKey: pair(),
  signedIdentityKey: pair(),
  signedPreKey: { keyPair: pair(), signature: zeros(64), keyId: 1 },
  registrationId: 1,
  me: { id: '123456789012:1@s.whatsapp.net' }
}

export async function useMultiFileAuthState(dir) {
  return { state: { creds: {} }, saveCreds: () => writeFileSync(join(dir, 'creds.json'), JSON.stringify(creds)) }
}

export function makeWASocket() {
  const ev = new EventEmitter()
  const socket = {
    ev,
    ws: new EventEmitter(),
    user: { id: '123456789012:3@s.whatsapp.net', name: 'Journey Account Name' },
    sendMessage: async (chatId, content) => {
      const failed = existsSync(at('fail-send'))
      appendFileSync(at('sent.log'), JSON.stringify({ chatId, message: content.text, failed }) + '\n')
      if (failed) throw new Error('fixture: not delivered')
      return { key: { id: 'out-' + randomBytes(6).toString('hex'), remoteJid: chatId, fromMe: true } }
    },
    readMessages: async () => {},
    sendReceipt: async () => {},
    sendReceipts: async () => {},
    sendPresenceUpdate: async () => {},
    updateMediaMessage: async () => {},
    groupMetadata: unused
  }
  const open = () => {
    ev.emit('creds.update', {})
    ev.emit('connection.update', { connection: 'open' })
  }
  setTimeout(() => {
    if (process.argv.includes('--pair-only')) {
      // A scan left over from an earlier attempt pairs nothing.
      rmSync(at('scan'), { force: true })
      const payload = 'journey-pairing-payload-' + randomBytes(12).toString('hex')
      appendFileSync(at('codes.log'), payload + '\n')
      ev.emit('connection.update', { qr: payload })
      const timer = setInterval(() => {
        if (!existsSync(at('scan'))) return
        clearInterval(timer)
        rmSync(at('scan'))
        open()
      }, 50)
      return
    }
    open()
    setInterval(() => {
      if (!existsSync(at('inbox.json'))) return
      const messages = JSON.parse(readFileSync(at('inbox.json'), 'utf8'))
      rmSync(at('inbox.json'))
      ev.emit('messages.upsert', { type: 'notify', messages })
    }, 50)
    writeFileSync(at('ready'), '')
  }, 10)
  return socket
}
