import { type FromGate, fromGateSchema, type ToGate } from '../access/gate-protocol.js'
import {
  type AccessAction,
  type AccessAnswer,
  type Command,
  claimedSchema,
  deliveriesSchema,
  MAX_REPORTS
} from '../access/wire.js'
import type { SendOutcome } from './bridge.js'
import { type Closures, createClosures } from './closures.js'

// One running bridge's side of admission: the grant list to its gate, what the gate hands back to the core, and the
// one send of each reply (docs/trd/access-requests.md#turns-and-delivery). Nothing here is written anywhere.

const MAX_WAITING = 20
const MAX_CHATS = 4
/** A turn may queue behind the model deadline; any other route answers at once. */
const TURN_TIMEOUT_MS = 5 * 60_000
/** A reply whose claim was asked for longer ago than this is not sent: the grant may have ended since. */
const CLAIM_MS = 2000

export interface AccessRelayOptions {
  runtimeId: string
  /** The parsed body of a 200 answer, or undefined. */
  request: (action: AccessAction, body: unknown, timeoutMs?: number) => Promise<unknown>
  post: (message: ToGate) => void
  send: (chat: string, text: string) => Promise<SendOutcome>
  /** The core saw this runtime recently enough to act on what it said. */
  fresh: () => boolean
  monotonic?: () => number
  /** Shared by every bridge of one runtime, so that a replaced one loses no closure. */
  closures?: Closures<Closing>
}

type Message = Extract<FromGate, { type: 'message' }>
type Report = Omit<Extract<FromGate, { type: 'report' }>, 'type' | 'closes'>

/** What the core has to be told of a closed scope: its newest report, and `earlier` ones that it has not taken. */
export type Closing = Report & { scope: string; earlier?: Report[] }

export type AccessRelay = ReturnType<typeof createAccessRelay>

export function createAccessRelay(options: AccessRelayOptions) {
  let closed = false
  let seq = 0
  let generation: number | undefined
  let grants: AccessAnswer['grants'] = []
  /** Commands given to the gate, with its answer once there is one. */
  const commands = new Map<string, FromGate | undefined>()
  /** The grants that the gate was told to load, until it has opened them. */
  const prepared = new Map<string, AccessAnswer['grants'][number]>()
  const closures = options.closures ?? createClosures<Closing>()
  const monotonic = options.monotonic ?? (() => performance.now())
  /** A lost one returns with the sender's next message. */
  const reports: Report[] = []
  let reporting = false
  /** Waiting messages by chat, and the chats whose turn runs. */
  const waiting = new Map<string, Message[]>()
  const busy = new Set<string>()

  const call = (action: AccessAction, body: Record<string, unknown>, timeoutMs?: number) =>
    options.request(action, { schemaVersion: 3, runtimeId: options.runtimeId, generation, ...body }, timeoutMs)

  const grantOf = (chat: string, epoch: number) =>
    !closed && options.fresh()
      ? grants.find((g) => g.epoch === epoch && (g.address === chat || g.lid === chat))
      : undefined
  const granted = (chat: string, epoch: number): boolean => grantOf(chat, epoch) !== undefined

  const postGrants = () => options.post({ type: 'grants', seq: ++seq, grants })

  async function flushReports(): Promise<void> {
    if (closed || reporting || generation === undefined) return
    const batch: Report[] = []
    /** One event may close two chats; the core hears of it once. */
    const sent = new Set<string>()
    const taken: number[] = []
    /** Closures of which only a part fits. The rest stays owed. */
    const partly: { number: number; scope: string; left: Report[] }[] = []
    for (const { number, report } of closures.owed()) {
      const { scope, earlier = [], ...newest } = report
      const all = [...earlier, newest]
      const left = all.filter((each) => {
        const key = JSON.stringify(each)
        if (sent.has(key)) return false
        if (batch.length >= MAX_REPORTS) return true
        sent.add(key)
        batch.push(each)
        return false
      })
      if (left.length === 0) taken.push(number)
      else if (left.length < all.length) partly.push({ number, scope, left })
    }
    batch.push(...reports.splice(0, MAX_REPORTS - batch.length))
    if (batch.length === 0) return
    reporting = true
    try {
      // What closed a scope goes first, and stays owed until the core answers that it has taken it.
      if ((await call('report', { reports: batch })) === undefined) return
      closures.taken(taken)
      for (const { number, scope, left } of partly)
        closures.amend(scope, number, { ...left.at(-1)!, scope, earlier: left.slice(0, -1) })
    } finally {
      reporting = false
    }
  }

  /** The grant leaves at once, here and at the gate. The report is owed until the core has taken it. */
  function close(scope: string, report: Report): void {
    const earlier = closures
      .owed()
      .filter((each) => each.report.scope === scope)
      .flatMap(({ report: { scope: _scope, earlier: before = [], ...newest } }) => [...before, newest])
    // One of each pair is enough, and the newest one is sent anyway.
    const pairs = new Map(earlier.map((each) => [`${each.address} ${each.twin}`, each]))
    pairs.delete(`${report.address} ${report.twin}`)
    const kept = [...pairs.values()]
    closures.close(scope, { ...report, scope, ...(kept.length ? { earlier: kept } : {}) })
    grants = grants.filter((grant) => grant.address !== scope)
    prune()
  }

  /** What waits for an epoch that is no longer granted leaves the queue, so that it holds no later message out. */
  function prune(): void {
    for (const [address, queue] of waiting) {
      const kept = queue.filter((message) =>
        grants.some((g) => g.epoch === message.epoch && (g.address === message.chat || g.lid === message.chat))
      )
      if (kept.length) waiting.set(address, kept)
      else waiting.delete(address)
    }
  }

  /** Opened grants whose `open` the core still repeats: it has not had the answer, so its list cannot hold them. */
  function outstanding(next: Command[]): AccessAnswer['grants'] {
    return next.flatMap((each) => {
      if (each.type !== 'open' || !commands.get(keyOf('open', each))) return []
      const grant = prepared.get(each.requestId)
      return grant?.epoch === each.epoch && grant.cutoff === each.cutoff ? [grant] : []
    })
  }

  /** Evidence that the gate found against the grants in `closes`. */
  function closeFor(closes: { address: string; epoch: number }[], report: Report): void {
    for (const { address, epoch } of closes) {
      const listed = grants.find((grant) => grant.address === address)
      // About an epoch that the core has replaced since: told all the same, and it closes nothing newer.
      const stale = `${address} ${report.address} ${report.twin}`
      if (listed && listed.epoch > epoch) closures.close(stale, { ...report, scope: stale })
      else close(address, report)
    }
    postGrants()
    void flushReports()
  }

  const keyOf = (type: 'load' | 'open', m: { requestId: string; epoch: number }) => `${type}:${m.requestId}:${m.epoch}`

  /** Each command reaches the gate once. A repeat means that the core has not had the answer. */
  function command(next: Command): void {
    const key = keyOf(next.type, next)
    // Not while the core has a closure of this scope to take: it would open what was closed.
    if (next.type === 'load' && closures.owes(next.address)) return
    if (next.type === 'load') {
      closures.epoch(next.address, next.epoch)
      const { kind, address, lid, epoch } = next
      prepared.set(next.requestId, { kind, address, lid, epoch, cutoff: 0 })
    } else {
      const loaded = prepared.get(next.requestId)
      if (loaded?.epoch === next.epoch) loaded.cutoff = next.cutoff
    }
    if (!commands.has(key)) {
      commands.set(key, undefined)
      options.post(next)
      return
    }
    const answer = commands.get(key)
    if (answer) void call('answer', { answer })
  }

  async function turn(message: Message): Promise<void> {
    const { type: _type, ...body } = message
    if (!granted(body.chat, body.epoch)) return
    // Asked once. A lost answer drops the reply; it is never asked for again.
    const answered = deliveriesSchema.safeParse(await call('turn', body, TURN_TIMEOUT_MS))
    if (!answered.success) return
    for (const { id } of answered.data.deliveries) {
      const key = { epoch: body.epoch, mid: body.mid, deliveryId: id }
      // Closed or replaced while the model ran: nothing is claimed.
      if (!granted(body.chat, body.epoch)) return
      const askedAt = monotonic()
      const claim = claimedSchema.safeParse(await call('claim', key))
      if (!claim.success) return
      const { chat, epoch, text } = claim.data.delivery
      // The newest list and the age of the claim, immediately before the send.
      const current = monotonic() - askedAt <= CLAIM_MS && epoch === body.epoch && granted(chat, epoch)
      const outcome = current ? await options.send(chat, text) : 'failed'
      await call('ack', { ...key, outcome })
    }
  }

  function pump(): void {
    for (const [chat, queue] of waiting) {
      if (busy.size >= MAX_CHATS) return
      if (busy.has(chat)) continue
      const next = queue.shift()!
      // Back of the line, so that one busy chat does not keep the others waiting.
      waiting.delete(chat)
      if (queue.length) waiting.set(chat, queue)
      busy.add(chat)
      void turn(next)
        .catch(() => {})
        .finally(() => {
          busy.delete(chat)
          if (!closed) pump()
        })
    }
  }

  return {
    /** What one answer of the core holds. Without access the list is empty. */
    apply(access: AccessAnswer | undefined): void {
      if (closed) return
      generation = access?.generation
      if (generation !== undefined) closures.binding(generation)
      const listed = access?.grants ?? []
      // Listed while its closure is still owed, an epoch may be the one that answers it: it is not counted as closed.
      for (const each of listed) if (!closures.owes(each.address)) closures.epoch(each.address, each.epoch)
      const open = outstanding(access?.commands ?? [])
      const kept = listed.filter((each) => !open.some((grant) => grant.address === each.address))
      // A closed epoch never returns to the gate, whatever an older list of the core still says.
      grants = [...kept, ...open].filter((each) => closures.allows(each.address, each.epoch))
      // Without access nothing is known to have ended: what waits is asked about again when its turn comes.
      if (access) prune()
      postGrants()
      for (const next of access?.commands ?? []) command(next)
      void flushReports()
    },
    /** A message from the gate. */
    receive(value: unknown): void {
      const parsed = fromGateSchema.safeParse(value)
      if (closed || !parsed.success) return
      const message = parsed.data
      if (message.type === 'report') {
        const { type: _type, closes, ...report } = message
        if (closes) closeFor(closes, report)
        else {
          reports.push(report)
          if (reports.length > MAX_REPORTS) reports.shift()
        }
      } else if (message.type === 'loaded' || message.type === 'opened') {
        commands.set(keyOf(message.type === 'loaded' ? 'load' : 'open', message), message)
        void call('answer', { answer: message })
        const grant = message.type === 'opened' ? prepared.get(message.requestId) : undefined
        // The gate is open: the first message does not wait for the next list, which replaces this.
        if (grant?.epoch === message.epoch && grant.cutoff > 0) {
          if (closures.allows(grant.address, grant.epoch))
            grants = [...grants.filter((each) => each.address !== grant.address), grant]
        }
      } else if (message.type === 'message') {
        const grant = grantOf(message.chat, message.epoch)
        if (!grant) return
        // One person by phone or by LID is one chat.
        const queue = waiting.get(grant.address) ?? []
        if (queue.length >= MAX_WAITING) return
        queue.push(message)
        waiting.set(grant.address, queue)
        pump()
      }
    },
    /** The bridge stopped: what waits is dropped, and nothing more is sent. */
    close(): void {
      closed = true
      waiting.clear()
      reports.length = 0
    }
  }
}
