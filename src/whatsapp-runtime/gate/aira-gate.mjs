// AIRA's gate inside the pinned bridge's process (docs/trd/access-requests.md#bridge-gate). Loaded with
// `node --import` before bridge.js; while Node loads it, the gate inserts one reviewed line into the bridge's
// inbound loop, in memory, which calls `globalThis.airaGate`. The hashes of both forms are in registry.json.
// The bridge stays closed by its own rules. This observer never throws into it, and writes nothing anywhere.
// No dependency. The shapes on the channel are those of src/access/gate-protocol.ts.

import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'

const ANCHOR = '      if (!msg.message) continue;\n'
const LINE = '      globalThis.airaGate(type, msg, sock.user);\n'

const STALE_MS = 10_000
const REPORT_EVERY_MS = 10_000
const SEEN_EVERY_MS = 1000
const MAX_SCOPES = 1000
const MAX_GRANTS = 500
const MAX_NAME = 80
const MAX_TEXT = 32_768
const MAX_MID = 200

const JID = /^([0-9]{5,20})(?::[0-9]{1,4})?@(s\.whatsapp\.net|lid)$/
// The grammar of src/whatsapp/protocol.ts, repeated because this module imports nothing. A test pins both.
const IDENTITY = /^([0-9]{5,20})(?:_[0-9]+)?(?::[0-9]+)?@(s\.whatsapp\.net|lid|hosted|hosted\.lid)$/
const PHONE = /^[0-9]{5,20}@s\.whatsapp\.net$/
const LID = /^[0-9]{5,20}@lid$/

/** A person's address without its device part, or null for every other kind of address. */
export function parseJid(value) {
  const match = typeof value === 'string' ? JID.exec(value) : null
  if (!match) return null
  return { type: match[2] === 'lid' ? 'lid' : 'phone', value: `${match[1]}@${match[2]}` }
}

/** The number and server of a device identity of the linked account, or nothing. */
export function parseIdentity(id) {
  const [, number, server] = (typeof id === 'string' && IDENTITY.exec(id)) || []
  return number ? { number, server } : undefined
}

/** A whole second from a number or a protobuf Long, or null. */
export function serverSeconds(value) {
  let seconds = value
  if (value && typeof value === 'object') {
    if (typeof value.toNumber === 'function') seconds = value.toNumber()
    else if (value.high === 0 && Number.isInteger(value.low)) seconds = value.low >>> 0
  }
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null
}

/** Steps 2 and 3: the metadata of a message from one other person, or null. */
export function directEvent(msg, account) {
  const key = msg?.key
  // Each form of the account without its agent and device parts.
  const [phoneOwn, lidOwn] = [account?.id, account?.lid].map((id) => {
    const identity = parseIdentity(id)
    return identity && `${identity.number}@${identity.server}`
  })
  const own = phoneOwn?.endsWith('@s.whatsapp.net') ? phoneOwn : undefined
  if (!key || !own || key.fromMe || msg.broadcast || !msg.message) return null
  const chat = parseJid(key.remoteJid)
  if (!chat) return null
  const alt = parseJid(key.remoteJidAlt)
  const twin = alt && alt.type !== chat.type ? alt : null
  const forms = [chat.value, twin?.value]
  if (forms.includes(own) || forms.includes(lidOwn ?? own)) return null
  if (key.participant && !forms.includes(parseJid(key.participant)?.value)) return null
  const mid = key.id
  const sentAt = serverSeconds(msg.messageTimestamp)
  if (typeof mid !== 'string' || !mid || mid.length > MAX_MID || sentAt === null) return null
  const phone = chat.type === 'phone' ? chat.value : twin?.value
  const lid = chat.type === 'lid' ? chat.value : twin?.value
  return { chat: chat.value, twin: twin?.value, phone, lid, mid, sentAt }
}

/**
 * The open and loaded grants that this event names by either form. It fits when it names one of them and that one
 * holds every form of the event; anything else is evidence against all of them.
 */
export function touched(grants, event) {
  const found = grants.filter(
    (grant) => (event.phone && grant.address === event.phone) || (event.lid && grant.lid === event.lid)
  )
  const [grant] = found
  const fits =
    found.length === 1 && (!event.phone || grant.address === event.phone) && (!event.lid || grant.lid === event.lid)
  return { found, fits }
}

/** The words of a plain or linked text, also a disappearing one. No other field of the message is read. */
export function plainText(message) {
  if (!message || typeof message !== 'object') return null
  let content = message
  const kinds = (value) => Object.keys(value).filter((name) => name !== 'messageContextInfo')
  let names = kinds(content)
  if (names.length === 1 && names[0] === 'ephemeralMessage') {
    content = content.ephemeralMessage?.message
    if (!content || typeof content !== 'object') return null
    names = kinds(content)
  }
  if (names.length !== 1) return null
  let text = null
  if (names[0] === 'conversation') text = content.conversation
  else if (names[0] === 'extendedTextMessage') {
    const extended = content.extendedTextMessage
    if (extended?.viewOnce !== true) text = extended?.text
  }
  return typeof text === 'string' && text.length <= MAX_TEXT && text.trim() !== '' ? text : null
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value, names) =>
  isObject(value) && Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name))
const count = (value) => Number.isSafeInteger(value) && value >= 0
const second = (value) => Number.isSafeInteger(value) && value > 0
const requestId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 64
const scope = (value) =>
  value.kind === 'dm' &&
  typeof value.address === 'string' &&
  PHONE.test(value.address) &&
  (value.lid === null || (typeof value.lid === 'string' && LID.test(value.lid))) &&
  count(value.epoch)

/** A message from the runtime in one of its exact shapes, or null. */
export function parseRuntimeMessage(value) {
  if (!isObject(value)) return null
  if (value.type === 'grants') {
    const valid =
      exact(value, ['type', 'seq', 'grants']) &&
      count(value.seq) &&
      Array.isArray(value.grants) &&
      value.grants.length <= MAX_GRANTS &&
      value.grants.every(
        (grant) => exact(grant, ['kind', 'address', 'lid', 'epoch', 'cutoff']) && scope(grant) && second(grant.cutoff)
      )
    return valid ? value : null
  }
  if (value.type === 'load') {
    const valid =
      exact(value, ['type', 'requestId', 'epoch', 'kind', 'address', 'lid']) &&
      requestId(value.requestId) &&
      scope(value)
    return valid ? value : null
  }
  if (value.type === 'open') {
    const valid =
      exact(value, ['type', 'requestId', 'epoch', 'cutoff']) &&
      requestId(value.requestId) &&
      count(value.epoch) &&
      second(value.cutoff)
    return valid ? value : null
  }
  return null
}

export function createGate({ send, monotonic, wall }) {
  let grants = null
  let listAt = 0
  let lastSeq = -1
  let pending = null
  let dead = false
  let newest = null
  let unsent = false
  let seenAt = Number.NEGATIVE_INFINITY
  const reported = new Map()
  /** Epochs that evidence has closed. Only a later epoch of the core opens the chat again. */
  const suspended = new Set()
  const epochKey = (grant) => `${grant.address} ${grant.epoch}`

  const fresh = () => !dead && grants !== null && monotonic() - listAt <= STALE_MS

  function shut() {
    grants = null
    pending = null
  }

  function post(message) {
    try {
      send(message)
    } catch {
      // A lost message stays lost. Nothing is written and nothing is retried.
    }
  }

  function flushSeen() {
    if (!unsent || !fresh() || monotonic() - seenAt < SEEN_EVERY_MS) return
    seenAt = monotonic()
    unsent = false
    post({ type: 'seen', ...newest })
  }

  /** The newest server time of this process, from messages that others sent. */
  function noteServerTime(msg) {
    if (msg?.key?.fromMe !== false) return
    const serverTime = serverSeconds(msg.messageTimestamp)
    if (serverTime === null || (newest && serverTime <= newest.serverTime)) return
    newest = { serverTime, localAt: wall() }
    unsent = true
  }

  /** One report for each scope in ten seconds, from a table that cannot grow past its bound. */
  function mayReport(scopeKey) {
    const at = monotonic()
    const last = reported.get(scopeKey)
    if (last !== undefined && at - last < REPORT_EVERY_MS) return false
    reported.delete(scopeKey)
    // Entries are in the order they were written, so the oldest are first.
    for (const [key, time] of reported) {
      if (reported.size < MAX_SCOPES || at - time < REPORT_EVERY_MS) break
      reported.delete(key)
    }
    if (reported.size >= MAX_SCOPES) return false
    reported.set(scopeKey, at)
    return true
  }

  function observe(msg, account) {
    if (!fresh()) return
    const event = directEvent(msg, account)
    if (!event) return
    const { mid, sentAt } = event
    const { found, fits } = touched(pending ? [...grants, pending] : grants, event)
    if (found.length > 0 && !fits) {
      // Before anything else, and past the ten second limit: the runtime keeps this one.
      for (const grant of found) suspended.add(epochKey(grant))
      report(msg, event, { closes: found.map(({ address, epoch }) => ({ address, epoch })) })
      return
    }
    const [grant] = found
    if (grant && grant !== pending) {
      if (suspended.has(epochKey(grant)) || sentAt <= grant.cutoff) return
      const text = plainText(msg.message)
      if (text === null) return
      post({ type: 'message', kind: 'dm', chat: event.chat, sender: event.chat, mid, sentAt, epoch: grant.epoch, text })
      return
    }
    if (mayReport(event.phone ?? event.lid)) report(msg, event)
  }

  function report(msg, event, extra = {}) {
    const pushName = msg.pushName
    const name = typeof pushName === 'string' ? [...pushName.slice(0, 2 * MAX_NAME)].slice(0, MAX_NAME).join('') : ''
    post({
      type: 'report',
      kind: 'dm',
      address: event.chat,
      ...(event.twin ? { twin: event.twin } : {}),
      mid: event.mid,
      sentAt: event.sentAt,
      ...(name ? { name } : {}),
      ...extra
    })
  }

  return {
    inbound(type, msg, account) {
      try {
        // History sync, offline backlog and retries arrive as another type.
        if (type !== 'notify') return
        noteServerTime(msg)
        flushSeen()
        observe(msg, account)
      } catch {
        // A fault loses this message. It never reaches the bridge.
      }
    },

    receive(value) {
      try {
        const message = parseRuntimeMessage(value)
        if (!message) return shut()
        if (dead) return
        if (message.type === 'grants') {
          if (message.seq <= lastSeq) return
          lastSeq = message.seq
          grants = message.grants
          listAt = monotonic()
          flushSeen()
          return
        }
        if (!fresh()) return shut()
        if (message.type === 'load') {
          pending = message
          grants = grants.filter((grant) => grant.address !== message.address)
          post({
            type: 'loaded',
            requestId: message.requestId,
            epoch: message.epoch,
            clock: wall(),
            seen: newest
          })
          return
        }
        if (pending?.requestId !== message.requestId || pending.epoch !== message.epoch) return
        const { kind, address, lid, epoch } = pending
        grants = [...grants, { kind, address, lid, epoch, cutoff: message.cutoff }]
        pending = null
        post({ type: 'opened', requestId: message.requestId, epoch })
      } catch {
        shut()
      }
    },

    close() {
      dead = true
      shut()
    }
  }
}

/** Joins the gate to this process's channel. Without a channel the gate never opens. */
export function install(host) {
  const gate = createGate({
    send: (message) => {
      // The callback keeps a closed channel from becoming an 'error' event in the bridge.
      if (host.connected) host.send(message, undefined, undefined, () => {})
    },
    monotonic: () => performance.now(),
    wall: () => Date.now()
  })
  globalThis.airaGate = gate.inbound
  if (!host.send) return
  host.on('message', gate.receive)
  host.on('disconnect', gate.close)
  // The channel must not keep a bridge alive that wants to exit.
  host.channel?.unref()
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** The reviewed source with the one line inserted. Anything else throws, which ends the process. */
function patchSource(source, registry) {
  if (sha256(source) !== registry.source) throw new Error('unreviewed bridge source')
  const parts = Buffer.from(source).toString('utf8').split(ANCHOR)
  if (parts.length !== 2) throw new Error('no single place for the gate')
  const patched = parts.join(LINE + ANCHOR)
  if (sha256(patched) !== registry.result) throw new Error('unreviewed patched bridge')
  return patched
}

/** Patches the entry, and no other module, while Node loads it. A missing registry ends the process here. */
function patchEntry(path) {
  const registry = JSON.parse(readFileSync(new URL('./registry.json', import.meta.url), 'utf8'))
  const entry = pathToFileURL(realpathSync(path)).href
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context)
      return url === entry ? { ...loaded, source: patchSource(loaded.source, registry) } : loaded
    }
  })
}

if (basename(process.argv[1] ?? '') === 'bridge.js') {
  patchEntry(process.argv[1])
  install(process)
}
