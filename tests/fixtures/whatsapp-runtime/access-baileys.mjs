// Stands in for Baileys under the real pinned bridge.js, for the run from request to reply. It opens no connection.
// It links at once, emits what the test drops into the control directory, and records every socket call. Every id is
// invented.
import { EventEmitter } from 'node:events'
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { syntheticCreds } from './creds.mjs'
import { numberRecords } from './number-records.mjs'

// Control files sit beside the session: the bundle directory must stay as it was hashed.
const home = join(dirname(process.argv[process.argv.indexOf('--session') + 1]), 'control')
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
    saveCreds: () => writeFileSync(join(dir, 'creds.json'), JSON.stringify(syntheticCreds()))
  }
}

export function makeWASocket({ auth }) {
  const ev = new EventEmitter()
  let sent = 0
  const socket = {
    ev,
    authState: auth,
    ws: new EventEmitter(),
    user: { id: '1234567890:3@s.whatsapp.net', name: 'fixture' },
    sendMessage: async (chatId, content) => {
      appendFileSync(join(home, 'sent.log'), JSON.stringify({ chatId, message: content.text }) + '\n')
      return { key: { id: `out-${++sent}`, remoteJid: chatId, fromMe: true } }
    },
    readMessages: async () => record('read'),
    sendReceipt: async () => record('receipt'),
    sendReceipts: async () => record('receipt'),
    sendPresenceUpdate: async () => record('presence'),
    updateMediaMessage: async () => record('update-media'),
    groupMetadata: async () => {
      appendFileSync(join(home, 'lookups.log'), 'group\n')
      const { subject, members } = JSON.parse(readFileSync(join(home, 'group.json'), 'utf8'))
      return { subject, participants: members.map((id) => ({ id })) }
    }
  }
  setTimeout(() => {
    ev.emit('creds.update', {})
    ev.emit('connection.update', { connection: 'open' })
    setInterval(() => {
      const inbox = join(home, 'inbox.json')
      if (!existsSync(inbox)) return
      const { type, messages } = JSON.parse(readFileSync(inbox, 'utf8'))
      rmSync(inbox)
      ev.emit('messages.upsert', { type, messages })
    }, 20)
    writeFileSync(join(home, 'ready'), '')
  }, 10)
  return socket
}
