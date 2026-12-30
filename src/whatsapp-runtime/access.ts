import { type FromGate, fromGateSchema, type ToGate } from '../access/gate-protocol.js'
import {
  type AccessAction,
  type AccessAnswer,
  type Command,
  claimedSchema,
  deliveriesSchema,
  type GateAnswer,
  MAX_REPORTS
} from '../access/wire.js'
import type { GroupInfo, SendOutcome } from './bridge.js'
import { type Closures, createClosures } from './closures.js'
import { createMembership } from './membership.js'

// One running bridge's side of admission: the grant list to its gate, what the gate hands back to the core, and the
// one send of each reply (docs/trd/access-requests.md#turns-and-delivery). Nothing here is written anywhere.

const MAX_WAITING = 20
const MAX_CHATS = 4
const MAX_NAME = 80
/** A turn may queue behind the model deadline; any other route answers at once. */
const TURN_TIMEOUT_MS = 5 * 60_000
/** A reply whose claim was asked for longer ago than this is not sent: the grant may have ended since. */
const CLAIM_MS = 2000
/** Synchronizations that carry one report which the core does not take. */
const REPORT_TRIES = 10

export interface AccessRelayOptions {
  runtimeId: string
  /** The parsed body of a 200 answer, or undefined. */
  request: (action: AccessAction, body: unknown, timeoutMs?: number) => Promise<unknown>
  post: (message: ToGate) => void
  send: (chat: string, text: string) => Promise<SendOutcome>
  /** The core saw this runtime recently enough to act on what it said. */
  fresh: () => boolean
  /** The bridge's metadata of a group, and the linked account's own addresses. Without both, no group is verified. */
  group?: (address: string) => Promise<GroupInfo | undefined>
  self?: () => string[]
  monotonic?: () => number
  /** Shared by every bridge of one runtime, so that a replaced one loses no closure. */
  closures?: Closures<Closing>
}

type Message = Extract<FromGate, { type: 'message' }>
type Reported = Extract<FromGate, { type: 'report' }>
type DirectReport = Omit<Extract<Reported, { kind: 'dm' }>, 'type' | 'closes'>
type GroupReport = Omit<Extract<Reported, { kind: 'group' }>, 'type'>
type Report = DirectReport | GroupReport

/** What the core has to be told of a closed group. Its address is the scope of the closure. */
export interface GroupClosing {
  kind: 'group'
  address: string
  event: 'join' | 'removed' | 'unverified'
  mid: string
  sentAt: number
  name?: string
}

/**
 * What the core has to be told of a closed scope. For private chats: the newest report, and `earlier` ones that it has
 * not taken. For a group: the newest notice.
 */
export type Closing = (DirectReport & { scope: string; earlier?: DirectReport[] }) | GroupClosing

/** The reports that one closure owes the core, oldest first. */
function owedReports(closing: Closing): (DirectReport | GroupClosing)[] {
  if (closing.kind === 'group') return [closing]
  const { scope: _scope, earlier = [], ...newest } = closing
  return [...earlier, newest]
}

export type AccessRelay = ReturnType<typeof createAccessRelay>

export function createAccessRelay(options: AccessRelayOptions) {
  let closed = false
  let seq = 0
  let generation: number | undefined
  /** This bridge, for what it closes before it is told its binding. */
  const bridge = {}
  let bound = false
  let grants: AccessAnswer['grants'] = []
  /** Commands given to the gate, with its answer once there is one. */
  const commands = new Map<string, GateAnswer | undefined>()
  /** The grants that the gate was told to load, until it has opened them. */
  const prepared = new Map<string, AccessAnswer['grants'][number]>()
  const membership = createMembership(options)
  const closures = options.closures ?? createClosures<Closing>()
  const monotonic = options.monotonic ?? (() => performance.now())
  /** Notices whose lookup has no result yet. Their reports wait for it. */
  const checking = new Set<number>()
  /** Private chats and mentions. A lost one returns with the sender's next message. */
  const reports: Report[] = []
  /** How often the core has not taken a report. */
  const failed = new WeakMap<Report, number>()
  let reporting = false
  /** Ordinary reports whose request has no answer yet. */
  let underWay: Report[] = []
  /** Reports that are not sent again. */
  const spent = new WeakSet<Report>()
  /** Waiting messages by chat, and the chats whose turn runs. */
  const waiting = new Map<string, Message[]>()
  const busy = new Set<string>()

  const call = (action: AccessAction, body: Record<string, unknown>, timeoutMs?: number) =>
    options.request(action, { schemaVersion: 3, runtimeId: options.runtimeId, generation, ...body }, timeoutMs)

  const grantOf = (chat: string, epoch: number, kind?: 'dm' | 'group') =>
    !closed && options.fresh() && closures.allows(chat, epoch)
      ? grants.find((g) => (!kind || g.kind === kind) && g.epoch === epoch && (g.address === chat || g.lid === chat))
      : undefined
  const granted = (chat: string, epoch: number): boolean => grantOf(chat, epoch) !== undefined

  const postGrants = () => options.post({ type: 'grants', seq: ++seq, grants })

  /** Ordinary reports go with a synchronization only, so that a burst of closures cannot use up their tries. */
  async function flushReports({ synced = false } = {}): Promise<void> {
    if (closed || reporting || generation === undefined) return
    const batch: (Report | GroupClosing)[] = []
    /** One event may close two chats; the core hears of it once. */
    const sent = new Set<string>()
    const taken: number[] = []
    /** Closures of which only a part fits. The rest stays owed. */
    const partly: { number: number; scope: string; left: DirectReport[] }[] = []
    for (const { number, report } of closures.owed()) {
      if (checking.has(number)) continue
      const all = owedReports(report)
      const left = all.filter((each) => {
        const key = JSON.stringify(each)
        if (sent.has(key)) return false
        if (batch.length >= MAX_REPORTS) return true
        sent.add(key)
        batch.push(each)
        return false
      })
      if (left.length === 0) taken.push(number)
      else if (left.length < all.length && report.kind === 'dm')
        partly.push({ number, scope: report.scope, left: left as DirectReport[] })
    }
    const ordinary = synced ? reports.splice(0, MAX_REPORTS - batch.length) : []
    batch.push(...ordinary)
    if (batch.length === 0) return
    reporting = true
    underWay = ordinary
    try {
      // What closed a scope goes first, and stays owed until the core answers that it has taken it.
      if ((await call('report', { reports: batch })) === undefined) return keep(ordinary)
      closures.taken(taken)
      for (const { number, scope, left } of partly)
        closures.amend(scope, number, { ...left.at(-1)!, scope, earlier: left.slice(0, -1) })
    } finally {
      reporting = false
      underWay = []
    }
  }

  /** A report that can end a grant. No approval covers it, and the fifty drop it only for another such one. */
  const evidence = (report: Report) => report.kind === 'dm' && report.conflict === true

  /** Drops down to fifty queued reports, the oldest first, and evidence last. */
  function trim(): void {
    while (reports.length > MAX_REPORTS)
      reports.splice(
        Math.max(
          0,
          reports.findIndex((each) => !evidence(each))
        ),
        1
      )
  }

  /**
   * A repeat about an approved chat could only ask again after a revocation. Only a grant that holds every form of the
   * report covers it: another form can be evidence against the grant.
   */
  function cover(listed: AccessAnswer['grants']): void {
    for (const report of [...reports, ...underWay]) {
      if (report.kind !== 'dm' || evidence(report)) continue
      const forms = report.twin ? [report.address, report.twin] : [report.address]
      if (listed.some((grant) => forms.every((form) => form === grant.address || form === grant.lid))) spent.add(report)
    }
    for (let i = reports.length - 1; i >= 0; i--) if (spent.has(reports[i]!)) reports.splice(i, 1)
  }

  /**
   * One failed request loses no private request. A mention is not kept: its group may have closed in the meantime.
   * The oldest go first and are the first to be dropped.
   */
  function keep(untaken: Report[]): void {
    if (closed) return
    const again = untaken.filter((report) => {
      const count = (failed.get(report) ?? 0) + 1
      failed.set(report, count)
      return report.kind === 'dm' && count < REPORT_TRIES && !spent.has(report)
    })
    reports.unshift(...again)
    trim()
  }

  /** The grant leaves at once, here and at the gate. The report is owed until the core has taken it. */
  function close(scope: string, report: DirectReport): void {
    const earlier = closures
      .owed()
      .flatMap((each) =>
        each.report.kind === 'dm' && each.report.scope === scope ? (owedReports(each.report) as DirectReport[]) : []
      )
    // One of each pair is enough, and the newest one is sent anyway.
    const pairOf = (each: DirectReport) => `${each.address} ${each.twin} ${each.conflict}`
    const pairs = new Map(earlier.map((each) => [pairOf(each), each]))
    pairs.delete(pairOf(report))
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
  function closeFor(closes: { address: string; epoch: number }[], report: DirectReport): void {
    for (const { address, epoch } of closes) {
      const listed = grants.find((grant) => grant.address === address)
      // About an epoch that the core has replaced since: told all the same, and it closes nothing newer.
      const stale = `${address} ${report.address} ${report.twin} ${report.conflict}`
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
      // A group's epoch is known once its membership is verified.
      if (next.kind === 'dm') closures.epoch(next.address, next.epoch)
      const { type: _type, requestId, ...grant } = next
      prepared.set(requestId, { ...grant, cutoff: 0 })
    } else {
      const loaded = prepared.get(next.requestId)
      if (loaded?.epoch === next.epoch) loaded.cutoff = next.cutoff
    }
    if (!commands.has(key)) {
      commands.set(key, undefined)
      if (next.type === 'load' && next.kind === 'group') void load(key, next)
      else options.post(next)
      return
    }
    const answer = commands.get(key)
    if (answer) void call('answer', { answer })
  }

  /** A group is loaded only while the account is verifiably in it. */
  async function load(key: string, next: Extract<Command, { type: 'load' }>): Promise<void> {
    const notice = closures.latest(next.address)
    const found = await membership.verify(next.address, { fresh: true })
    if (closed) return
    // A notice since then: not carried out. The core asks again, if it still wants to.
    if (closures.latest(next.address) !== notice) return void commands.delete(key)
    if (found.state === 'present') {
      closures.epoch(next.address, next.epoch)
      return options.post(next)
    }
    const answer: GateAnswer = { type: 'unverified', requestId: next.requestId, epoch: next.epoch }
    commands.set(key, answer)
    await call('answer', { answer })
  }

  const named = <T extends GroupClosing | GroupReport>(report: T, group: GroupInfo): T => {
    const name = [...group.name].slice(0, MAX_NAME).join('')
    return name ? { ...report, name } : report
  }

  /** A notice overtakes every mention of its group that still waits, and its grant leaves the gate at once. */
  function noticed(report: GroupClosing): number {
    membership.forget(report.address)
    for (let i = reports.length - 1; i >= 0; i--) {
      const each = reports[i]!
      if (each.kind === 'group' && each.address === report.address) reports.splice(i, 1)
    }
    const number = closures.close(report.address, report, bound ? undefined : bridge)
    if (grants.some((grant) => grant.address === report.address)) {
      grants = grants.filter((grant) => grant.address !== report.address)
      prune()
      postGrants()
    }
    return number
  }

  /** A join or a removal closes at once. A join or a mention is told only for a group that the account is in now. */
  async function groupEvent(report: GroupReport): Promise<void> {
    const { address, event } = report
    if (event === 'mention') {
      const notice = closures.latest(address)
      const found = await membership.verify(address, {})
      if (found.state === 'out') accountOut(report, notice)
      else if (!closed && found.state === 'present' && closures.latest(address) === notice)
        queueReport(named(report, found.group))
      return
    }
    // Until its lookup ends, and for good if this bridge stops first, a join is told as a removal.
    const notice = noticed({ ...report, event: 'removed' })
    if (event === 'removed') return flushReports()
    checking.add(notice)
    const found = await membership.verify(address, { fresh: true })
    checking.delete(notice)
    if (!closed && found.state === 'present')
      closures.amend(address, notice, named({ ...report, event: 'join' }, found.group))
    await flushReports()
  }

  function queueReport(report: Report): void {
    reports.push(report)
    const repeatable = underWay.filter((each) => each.kind === 'dm' && !spent.has(each))
    if (reports.length + repeatable.length <= MAX_REPORTS) return
    // The limit holds also for what is under way: that is the oldest, and it is not sent again.
    const plain = repeatable.find((each) => !evidence(each))
    if (plain) return void spent.add(plain)
    const queued = reports.findIndex((each) => !evidence(each))
    if (queued >= 0) reports.splice(queued, 1)
    else trim()
  }

  /** A lookup found the account out: the group closes at once, unless a notice has overtaken that lookup. */
  function accountOut(
    { address, mid, sentAt }: { address: string; mid: string; sentAt: number },
    notice: number
  ): void {
    if (closed || closures.latest(address) !== notice) return
    noticed({ kind: 'group', address, event: 'unverified', mid, sentAt })
    void flushReports()
  }

  /** True for a sender who is in the group with the account. */
  async function present(message: Extract<Message, { kind: 'group' }>): Promise<boolean> {
    const { chat, mid, sentAt } = message
    const notice = closures.latest(chat)
    const sender = [message.sender, ...(message.twin ? [message.twin] : [])]
    const found = await membership.verify(chat, { sender })
    if (found.state === 'out') accountOut({ address: chat, mid, sentAt }, notice)
    return found.state === 'present'
  }

  async function turn(message: Message): Promise<void> {
    const { type: _type, ...body } = message
    if (!granted(body.chat, body.epoch)) return
    if (message.kind === 'group' && (!(await present(message)) || !granted(body.chat, body.epoch))) return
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
      if (generation !== undefined) {
        closures.binding(generation, bridge)
        bound = true
      }
      const listed = access?.grants ?? []
      // Listed while its closure is still owed, a private epoch may be the one that answers it: it is not counted as
      // closed. A group's is, as no new form of an address can open it again.
      for (const each of listed)
        if (each.kind === 'group' || !closures.owes(each.address)) closures.epoch(each.address, each.epoch)
      const open = outstanding(access?.commands ?? [])
      const kept = listed.filter((each) => !open.some((grant) => grant.address === each.address))
      // A closed epoch never returns to the gate, whatever an older list of the core still says.
      grants = [...kept, ...open].filter((each) => closures.allows(each.address, each.epoch))
      // Without access nothing is known to have ended: what waits is asked about again when its turn comes.
      if (access) prune()
      postGrants()
      for (const next of access?.commands ?? []) command(next)
      cover(listed)
      void flushReports({ synced: true })
    },
    /** A message from the gate. */
    receive(value: unknown): void {
      const parsed = fromGateSchema.safeParse(value)
      if (closed || !parsed.success) return
      const message = parsed.data
      if (message.type === 'report') {
        const { type: _type, ...body } = message
        if (body.kind === 'group') void groupEvent(body)
        else {
          const { closes, ...report } = body
          if (closes) closeFor(closes, report)
          else queueReport(report)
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
        const grant = grantOf(message.chat, message.epoch, message.kind)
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
