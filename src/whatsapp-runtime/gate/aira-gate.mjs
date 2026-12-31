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
const LINE = '      globalThis.airaGate(type, msg, sock.user, sock.authState);\n'

const STALE_MS = 10_000
const REPORT_EVERY_MS = 10_000
/** A lookup in the session that takes longer counts as one that found nothing. */
const LOOKUP_MS = 1000
const SEEN_EVERY_MS = 1000
const MAX_SCOPES = 1000
const MAX_GRANTS = 500
const MAX_NAME = 80
const MAX_TEXT = 32_768
const MAX_MID = 200
/** A join notice older than this is a replay: it may close and never open. */
const JOIN_FRESH_MS = 60_000
// Fields that WhatsApp puts beside a text. The second is the sender's group key, which comes with a member's first text.
const BESIDE = ['messageContextInfo', 'senderKeyDistributionMessage']
// The pinned library's `messageStubType` of the group notices that count.
const JOINS = [20, 27]
const REMOVALS = [28, 32]
const CREATE = 20

// The grammar of src/whatsapp/protocol.ts, repeated because this module imports nothing. A test pins both. Every
// address is read by it: of the account, a chat, a participant and a sender.
const IDENTITY = /^([0-9]{5,20})(?:_[0-9]+)?(?::[0-9]+)?@(s\.whatsapp\.net|lid|hosted|hosted\.lid)$/
const PHONE = /^[0-9]{5,20}@s\.whatsapp\.net$/
const LID = /^[0-9]{5,20}@lid$/
const NUMBER = /^[0-9]{5,20}$/
const GROUP = /^[0-9]{5,20}(-[0-9]{5,20})?@g\.us$/

/** The number and server of a device identity, or nothing. */
export function parseIdentity(id) {
  const [, number, server] = (typeof id === 'string' && IDENTITY.exec(id)) || []
  return number ? { number, server } : undefined
}

/** A person's address without its agent and device parts, or null for every other kind of address. */
export function parseJid(value) {
  const identity = parseIdentity(value)
  if (identity?.server !== 's.whatsapp.net' && identity?.server !== 'lid') return null
  return { type: identity.server === 'lid' ? 'lid' : 'phone', value: `${identity.number}@${identity.server}` }
}

/**
 * What the session's own number records say about a pair or a single form. For a pair: `conflict` as soon as one record
 * names somebody else for either form, and `same` when both name each other. For a single form: the other one as
 * `twin` when both records name each other.
 * It reads the library's key store itself: `getPNForLID` would fill the record of the other direction from its own
 * answer, and `getLIDForPN` can ask WhatsApp's servers. A read that fails or is late is no record, and takes nothing
 * from what the other one says.
 */
async function lookUp(keys, { phone, lid }) {
  let timer
  const late = new Promise((done) => {
    timer = setTimeout(done, LOOKUP_MS)
    // It must not keep a bridge alive that wants to exit.
    timer.unref?.()
  })
  const stored = async (id) => {
    try {
      const value = (await keys.get('lid-mapping', [id]))?.[id]
      return typeof value === 'string' && NUMBER.test(value) ? value : undefined
    } catch {
      return undefined
    }
  }
  const read = (id) => Promise.race([stored(id), late])
  const ofPhone = (number) => read(number)
  const ofLid = (number) => read(`${number}_reverse`)
  const [pn, id] = [phone, lid].map((form) => form?.split('@')[0])
  /** Resolves only for a record that names somebody else. */
  const against = async (record, expected) => {
    const found = await record
    if (!found || found === expected) throw new Error('no conflict')
    return { conflict: true }
  }
  try {
    if (pn && id) {
      const records = [ofPhone(pn), ofLid(id)]
      const conflict = await Promise.any([against(records[0], id), against(records[1], pn)]).catch(() => undefined)
      if (conflict) return conflict
      const [byPhone, byLid] = await Promise.all(records)
      return byPhone === id && byLid === pn ? { same: true } : undefined
    }
    const found = pn ? await ofPhone(pn) : await ofLid(id)
    const back = found && (pn ? await ofLid(found) : await ofPhone(found))
    return back && back === (pn ?? id) ? { twin: `${found}@${pn ? 'lid' : 's.whatsapp.net'}` } : undefined
  } finally {
    clearTimeout(timer)
  }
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
  const phoneForm = parseJid(account?.id)
  const own = phoneForm?.type === 'phone' ? phoneForm.value : undefined
  const lidOwn = parseJid(account?.lid)?.value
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

/** The account's own addresses, by phone and LID. */
function ownForms(account) {
  return [parseJid(account?.id)?.value, parseJid(account?.lid)?.value].filter(Boolean)
}

/**
 * A group notice about the account: `join`, `removed`, or null. Of the participants only their addresses are read,
 * and of a `create` nothing: it carries the group's subject.
 */
export function groupNotice(msg, account, now) {
  const stub = msg?.messageStubType
  if (!JOINS.includes(stub) && !REMOVALS.includes(stub)) return null
  const address = msg.key?.remoteJid
  const mid = msg.key?.id
  const sentAt = serverSeconds(msg.messageTimestamp)
  if (typeof address !== 'string' || !GROUP.test(address) || sentAt === null) return null
  if (typeof mid !== 'string' || !mid || mid.length > MAX_MID) return null
  if (stub !== CREATE) {
    const own = ownForms(account)
    const named = msg.messageStubParameters?.some((parameter) => {
      const one = JSON.parse(parameter)
      return [one.id, one.phoneNumber, one.lid].some((id) => own.includes(parseJid(id)?.value))
    })
    if (!named) return null
  }
  const live = JOINS.includes(stub) && Math.abs(now - sentAt * 1000) <= JOIN_FRESH_MS
  return { address, mid, sentAt, event: live ? 'join' : 'removed' }
}

/**
 * The metadata of a group message from another person whose mention list names the account, or null. The mention
 * list is read before any text; a quoted message is never opened.
 */
export function mentionEvent(msg, account) {
  const key = msg?.key
  if (key?.fromMe !== false || msg.broadcast || !msg.message) return null
  const address = key.remoteJid
  if (typeof address !== 'string' || !GROUP.test(address)) return null
  const sender = parseJid(key.participant)
  const alt = parseJid(key.participantAlt)
  const own = ownForms(account)
  if (!sender || own.includes(sender.value) || (alt && own.includes(alt.value))) return null
  const twin = alt && alt.type !== sender.type ? alt.value : undefined
  const mid = key.id
  const sentAt = serverSeconds(msg.messageTimestamp)
  if (typeof mid !== 'string' || !mid || mid.length > MAX_MID || sentAt === null) return null
  const extended = textHolder(msg.message)?.extended
  const mentioned = extended?.contextInfo?.mentionedJid
  if (!Array.isArray(mentioned) || !mentioned.some((jid) => own.includes(parseJid(jid)?.value))) return null
  return { address, sender: sender.value, twin, mid, sentAt }
}

/**
 * Where the words of a message of one kind are: a plain or linked text, also a disappearing one. Decided by the
 * names of its fields alone, so that no content is read.
 */
function textHolder(message) {
  if (!message || typeof message !== 'object') return null
  let content = message
  const kinds = (value) => Object.keys(value).filter((name) => !BESIDE.includes(name))
  let names = kinds(content)
  if (names.length === 1 && names[0] === 'ephemeralMessage') {
    content = content.ephemeralMessage?.message
    if (!content || typeof content !== 'object') return null
    names = kinds(content)
  }
  if (names.length !== 1) return null
  if (names[0] === 'conversation') return { holder: content, field: 'conversation' }
  const extended = content.extendedTextMessage
  if (names[0] !== 'extendedTextMessage' || !isObject(extended) || extended.viewOnce === true) return null
  return Object.hasOwn(extended, 'text') ? { holder: extended, field: 'text', extended } : null
}

/** The words of a plain or linked text. No other field of the message is read. */
export function plainText(message) {
  const found = textHolder(message)
  const text = found?.holder[found.field]
  return typeof text === 'string' && text.length <= MAX_TEXT && text.trim() !== '' ? text : null
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value, names) =>
  isObject(value) && Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name))
const count = (value) => Number.isSafeInteger(value) && value >= 0
const second = (value) => Number.isSafeInteger(value) && value > 0
const requestId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 64
const person = (value) =>
  value.kind === 'dm' &&
  PHONE.test(value.address) &&
  (value.lid === null || (typeof value.lid === 'string' && LID.test(value.lid)))
const group = (value) => value.kind === 'group' && GROUP.test(value.address) && value.lid === null
const scope = (value) => typeof value.address === 'string' && (person(value) || group(value)) && count(value.epoch)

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
  /** Epochs that evidence or a notice has closed. Only a later epoch of the core opens the chat or group again. */
  const suspended = new Set()
  /** Every judgement that waited for a lookup, in the order of arrival. */
  let line = Promise.resolve()
  /** The mentions that wait for their lookup. */
  const held = new Set()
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

  /**
   * Judges an event once the session was asked about its forms. Each lookup starts at once and has its own time, so
   * that many of them wait no longer than one. Without a key store there is nothing to wait for.
   */
  function withOther(session, forms, judge) {
    const keys = session?.keys
    if (typeof keys?.get !== 'function') return judge()
    const found = lookUp(keys, forms)
    line = line
      .then(async () => judge(await found))
      .catch(() => {
        // A fault loses this message, as in `inbound`.
      })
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

  /** A join or a removal closes what was open for the group, also before the core has heard of it or answers again. */
  function observeNotice(msg, account) {
    if (dead) return
    // Reported also without a list: the runtime keeps it, and no later list restores the grant.
    const notice = groupNotice(msg, account, wall())
    if (!notice) return
    const { address, mid, sentAt, event } = notice
    for (const grant of grants ?? []) if (grant.address === address) suspended.add(epochKey(grant))
    // A mention from before the notice says nothing about the group after it.
    for (const mention of held) if (mention.address === address) held.delete(mention)
    if (pending?.address === address) {
      suspended.add(epochKey(pending))
      pending = null
    }
    post({ type: 'report', kind: 'group', address, event, mid, sentAt })
  }

  function observeMention(msg, account, session) {
    if (!fresh()) return
    const event = mentionEvent(msg, account)
    if (!event) return
    const own = ownForms(account)
    const forms = [event.sender, event.twin]
    const phone = forms.find((form) => form && PHONE.test(form))
    const lid = forms.find((form) => form && LID.test(form))
    held.add(event)
    withOther(session, { phone, lid }, (other) => {
      if (!held.delete(event) || own.includes(other?.twin)) return
      judgeMention(msg, { ...event, twin: other?.conflict ? undefined : (event.twin ?? other?.twin) })
    })
  }

  function judgeMention(msg, { address, sender, twin, mid, sentAt }) {
    if (!fresh()) return
    const listed = grants.find((each) => each.kind === 'group' && each.address === address)
    // A suspended epoch is no grant: the mention is told to the core like one without a grant.
    const grant = listed && !suspended.has(epochKey(listed)) ? listed : undefined
    if (grant) {
      if (sentAt <= grant.cutoff) return
      const text = plainText(msg.message)
      if (text === null) return
      const who = { sender, ...(twin ? { twin } : {}) }
      post({ type: 'message', kind: 'group', chat: address, ...who, mid, sentAt, epoch: grant.epoch, text })
    } else if (mayReport(address)) post({ type: 'report', kind: 'group', address, event: 'mention', mid, sentAt })
  }

  /** The private grants of now, with the one that is being activated. */
  const direct = () => (pending ? [...grants, pending] : grants).filter((grant) => grant.kind === 'dm')

  /** The other form that a grant holds for an event with a single one. */
  function heldTwin(event) {
    if (event.twin) return undefined
    const holder = touched(direct(), event).found.find((grant) => grant.address && grant.lid)
    return holder && (event.phone ? holder.lid : holder.address)
  }

  const withTwin = (event, twin) => ({ ...event, twin, phone: event.phone ?? twin, lid: event.lid ?? twin })

  function observe(msg, account, session) {
    if (!fresh()) return
    const event = directEvent(msg, account)
    if (event) ask(msg, event, ownForms(account), session)
  }

  /** The records are asked about the pair of the event or of the grant that it names, and else about its one form. */
  function ask(msg, event, own, session) {
    const pose = () => {
      const twin = heldTwin(event)
      return { twin, whole: twin ? withTwin(event, twin) : event }
    }
    let asked = pose()
    const answer = (other) => {
      if (!fresh()) return
      // The records were asked about another pair than the grant holds by now. They are asked again inside this
      // event's own place, so that no later message gets ahead of it.
      if (heldTwin(event) !== asked.twin) {
        asked = pose()
        return lookUp(session.keys, asked.whole).then(answer)
      }
      if (other?.conflict) return judge(msg, { ...asked.whole, conflict: true })
      if (own.includes(other?.twin)) return
      // A grant's pair that both records still name stays on the event: an activation may have ended without it.
      judge(msg, other?.twin ? withTwin(event, other.twin) : other?.same ? asked.whole : event)
    }
    withOther(session, asked.whole, answer)
  }

  /** Against the list and the grants of now: a lookup may have come between. */
  function judge(msg, event) {
    if (!fresh()) return
    const { mid, sentAt } = event
    // A private event is judged against private grants only.
    const { found, fits } = touched(direct(), event)
    if (found.length > 0 && (!fits || event.conflict)) {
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
    // Apart from the single forms: this event can be the only one that shows that they are one person.
    const scope = event.phone && event.lid ? `${event.phone} ${event.lid}` : (event.phone ?? event.lid)
    if (mayReport(event.conflict ? `${scope} conflict` : scope)) report(msg, event)
  }

  function report(msg, event, extra = {}) {
    const pushName = msg.pushName
    const name = typeof pushName === 'string' ? [...pushName.slice(0, 2 * MAX_NAME)].slice(0, MAX_NAME).join('') : ''
    post({
      type: 'report',
      kind: 'dm',
      address: event.chat,
      ...(event.twin ? { twin: event.twin } : {}),
      ...(event.conflict ? { conflict: true } : {}),
      mid: event.mid,
      sentAt: event.sentAt,
      ...(name ? { name } : {}),
      ...extra
    })
  }

  return {
    inbound(type, msg, account, session) {
      try {
        // The library hands every group notice over as `append`. It carries no content and no `seen` time.
        if (msg?.messageStubType && (type === 'notify' || type === 'append')) return observeNotice(msg, account)
        // History sync, offline backlog and retries arrive as another type.
        if (type !== 'notify') return
        noteServerTime(msg)
        flushSeen()
        if (typeof msg?.key?.remoteJid === 'string' && GROUP.test(msg.key.remoteJid))
          observeMention(msg, account, session)
        else observe(msg, account, session)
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
