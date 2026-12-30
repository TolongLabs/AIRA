import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { type AccessAnswer, ADMISSION, CAPABILITIES } from '../access/wire.js'
import { readPrivateText, writePrivateText } from '../config/private-store.js'
import { ensurePrivateToken, verifyStandaloneOwnerToken } from '../config/standalone-owner.js'
import {
  accountSchema,
  bundleIdSchema,
  eventSchema,
  LINK_LOSS_MS,
  LINK_TOKEN_FILE,
  type LinkAnswer,
  type LinkReason,
  type RuntimePhase,
  reasonSchema,
  STOP_AFTER_MS,
  syncSchema
} from './protocol.js'

// The core's side of the managed WhatsApp runtime (docs/trd/whatsapp-runtime.md#pairing-states).

const ATTEMPT_MS = 180_000
/** After its own start the core hears only a runtime with a bridge, so that one still running reports first. */
const START_WAIT_MS = 10_000
/** Runtime ids whose order the core remembers. Beyond it an unknown one is refused, and none is ever forgotten. */
const MAX_RUNTIMES = 4096

/** Grants still to end. Far more than one installation can owe at a time. */
const MAX_ENDING = 32
/** More than a record with all of them takes. */
const RECORD_BYTES = 8192

const installationId = z.string().regex(/^[0-9a-f]{32}$/)
/**
 * What grants belong to: these three, always together. The generation is the one at which the account was linked, and
 * a later attempt never changes it.
 */
const bindingSchema = z.strictObject({
  installationId,
  account: accountSchema,
  generation: z.number().int().nonnegative()
})

type Binding = z.infer<typeof bindingSchema>
const keyOf = ({ installationId, account, generation }: Binding): string => `${installationId}:${account}:${generation}`
const unique = (bindings: Binding[]): Binding[] => [...new Map(bindings.map((b) => [keyOf(b), b])).values()]

const recordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  installationId,
  state: z.enum([
    'absent',
    'prepared',
    'awaiting_scan',
    'linked_unapproved',
    'ready',
    'expired',
    'failed',
    'cancelled',
    'unlinked'
  ]),
  reason: reasonSchema.nullable(),
  generation: z.number().int().nonnegative(),
  attemptId: z.uuid().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  bundleId: bundleIdSchema.nullable(),
  binding: bindingSchema.nullable(),
  /** Bindings whose grants have to end and have not yet. They are stored first, so that a restart ends them too. */
  ending: z.array(bindingSchema).max(MAX_ENDING),
  /** The session still has to be deleted by the runtime. */
  cleanup: z.boolean()
})
const isLinked = (state: string): boolean => state === 'linked_unapproved' || state === 'ready'
/** The fields each state allows. A record that breaks this is damaged and is never replaced. */
const storedSchema = recordSchema.refine((value) => {
  const { state, attemptId, bundleId, binding, expiresAt, cleanup } = value
  const own = [...value.ending, ...(binding ? [binding] : [])]
  if (own.some((each) => each.installationId !== value.installationId)) return false
  // No binding is younger than the record, and none is both live and still to end.
  if (own.some((each) => each.generation < 1 || each.generation > value.generation)) return false
  if (unique(own).length !== own.length) return false
  if (attemptId !== null && value.generation < 1) return false
  if (state === 'awaiting_scan' && own.some((each) => each.generation >= value.generation)) return false
  if (value.reason === 'wrong_account' && binding) return false
  const ended = state === 'expired' || state === 'failed' || state === 'cancelled' || state === 'unlinked'
  if ((value.reason !== null) !== ended || (expiresAt !== null) !== (state === 'awaiting_scan')) return false
  if (cleanup && !ended) return false
  if (state === 'absent' || state === 'prepared') return attemptId === null && bundleId === null && binding === null
  if (state === 'unlinked') return binding === null
  if (state === 'awaiting_scan') return attemptId !== null && bundleId !== null
  return ended ? attemptId !== null : attemptId !== null && bundleId !== null && binding !== null
})
type LinkRecord = z.infer<typeof recordSchema>
const recordPath = (dataRoot: string): string => join(dataRoot, 'standalone', 'whatsapp.json')
export type LinkState = LinkRecord['state']
/** A record still to be stored, and the bindings whose grants all end before it is. */
type Plan = { next: LinkRecord; ends: Binding[] }
export interface LinkView {
  schemaVersion: 1
  state: LinkState
  reason: LinkReason | null
  generation: number
  attemptId: string | null
  expiresAt: string | null
  online: boolean
  account: string | null
}

export class LinkError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(code)
  }
}

export class CredentialsNotSeparate extends Error {
  constructor() {
    super('private credentials are not separate')
  }
}

/**
 * For a core that could not load its link: whether a Hermes attachment is still refused. In the start window, the bridge
 * of a stored `ready` binding may run unheard, and only a record that reads as something else rules that out.
 */
export function unloadedStartExclusion(dataRoot: string, monotonic: () => number = () => performance.now()) {
  const startedAt = monotonic()
  let possible = true
  try {
    const stored = readPrivateText(recordPath(dataRoot), RECORD_BYTES)
    possible = stored !== undefined && storedSchema.parse(JSON.parse(stored)).state === 'ready'
  } catch {
    // What cannot be read rules nothing out.
  }
  return (): boolean => possible && monotonic() - startedAt < START_WAIT_MS
}

export interface LinkOptions {
  dataRoot: string
  bundleId: string
  buildSha: string
  /** Wall time, for the expiry of attempts and codes. */
  now?: () => Date
  /** Milliseconds that never jump, for the lease and the start window. */
  monotonic?: () => number
  /** True while a Hermes route is connected. One installation uses one of the two. */
  hermesActive?: () => boolean
  /**
   * Every grant of this binding ends, durably when it returns. It may run again for the same three values after a crash
   * or a failed write, and must reach the same state each time.
   */
  onBindingInvalidated?: (binding: Binding) => void
  /** The grants and commands of the current binding, for a `run` answer. */
  access?: () => Omit<AccessAnswer, 'generation'>
}

interface Runtime {
  id: string
  lastSeen: number
  /** The latest synchronization was judged completely. */
  judged: boolean
  compatible: boolean
  phase: RuntimePhase
  session: string | null
  account: Sync['account']
  connected: boolean
  attemptId: string | null
  generation: number | null
  /** It can enforce admission. */
  capable: boolean
  /** It can also enforce group mentions. */
  groups: boolean
}

type Sync = z.infer<typeof syncSchema>

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new LinkError(400, 'invalid_body')
  return parsed.data
}

const senderSchema = z.object({ runtimeId: z.uuid(), seq: z.number().int().positive().optional().catch(undefined) })
const attemptBody = z.strictObject({ attemptId: z.uuid() })
const generationBody = z.strictObject({ expectedGeneration: z.number().int().nonnegative() })
const encode = (record: LinkRecord): string => JSON.stringify(record) + '\n'

/** Exactly this list. A joined comparison would take `admission,groups` as one name for both. */
const names = (capabilities: string[] | undefined, known: string[]): boolean =>
  capabilities?.length === known.length && known.every((name, at) => capabilities[at] === name)

export function createWhatsAppLink(options: LinkOptions) {
  const now = options.now ?? (() => new Date())
  const monotonic = options.monotonic ?? (() => performance.now())
  const path = recordPath(options.dataRoot)
  const tokenPath = join(options.dataRoot, 'standalone', LINK_TOKEN_FILE)
  // A stored binding without its credential is damage: a new one would hide that.
  if (readPrivateText(path, RECORD_BYTES) !== undefined && readPrivateText(tokenPath, 65) === undefined)
    throw new Error('the link credential of a stored binding is missing')
  // Each is checked for its exact form, and no two may be equal: the link credential must open nothing else.
  const tokens = ['owner.token', 'gateway.token', LINK_TOKEN_FILE].map((name) =>
    ensurePrivateToken(options.dataRoot, name)
  )
  if (new Set(tokens).size !== tokens.length) throw new CredentialsNotSeparate()
  const token = tokens[2]!
  const startedAt = monotonic()

  /** The exact text last known to be stored. */
  let published = readPrivateText(path, RECORD_BYTES)
  let record: LinkRecord =
    published === undefined
      ? {
          schemaVersion: 1,
          installationId: randomBytes(16).toString('hex'),
          state: 'absent',
          reason: null,
          generation: 0,
          attemptId: null,
          expiresAt: null,
          bundleId: null,
          binding: null,
          ending: [],
          cleanup: false
        }
      : storedSchema.parse(JSON.parse(published))
  /**
   * Doubt. While this is set, the stored record may differ from `record`, or something failed unjudged: the link is
   * closed. Only `recover` clears it.
   */
  let pending: Plan | undefined
  /** Bindings whose grants already ended, so that a failed write never ends them twice. */
  const endedGrants = new Set<string>()
  /** A file was damaged. Events and a new attempt wait for a newly judged synchronization. */
  let suspect = false
  // Contradictions, by binding. They are noted before anything that can fail, and follow the binding wherever it is.
  /** Bindings that a bridge showed another account for, with the generations of those bridges. */
  const refused = new Map<string, Set<number>>()
  /** Bindings of which the runtime has no session. */
  const lost = new Set<string>()
  /** The monotonic end of the open attempt, so that a changed wall clock never extends it. */
  let deadline = Number.POSITIVE_INFINITY
  let runtime: Runtime | undefined
  let code: { size: number; modules: string; expiresAt: number; deadline: number } | 'expired' | undefined
  /** The ordinal of the last code taken for this generation. */
  let ordinal = 0
  /** The last word on the pairing bridge of an attempt: when it was reported, and whether it is past showing codes. */
  let pairing: { attemptId: string; at: number; gone: boolean } | undefined

  const contradicted = (binding: Binding | null): boolean =>
    binding !== null && (lost.has(keyOf(binding)) || refused.has(keyOf(binding)))

  /**
   * The same result, unless a noted contradiction has overtaken its binding: that ends the binding, so that no result is
   * published with one that is already known to be wrong. A missing session outranks a wrong account.
   */
  function overtaken(plan: Plan): Plan {
    const { next } = plan
    // A wrong account that is still to be stored has removed its binding already: a missing session outranks it too.
    const removed = next.reason === 'wrong_account' && next.generation === record.generation ? record.binding : null
    const binding = next.binding ?? removed
    if (!contradicted(binding)) return plan
    const key = keyOf(binding!)
    if (!next.binding && !lost.has(key)) return plan
    const ends = unique([...plan.ends, binding!])
    const end = { ...next, binding: null }
    // A later attempt that only kept the binding goes on, or keeps its own outcome, without it.
    const own =
      isLinked(next.state) || (next.state !== 'awaiting_scan' && refused.get(key)?.has(next.generation) === true)
    if (next.state !== 'awaiting_scan' && lost.has(key))
      return {
        ends,
        next: storedSchema.parse({
          ...end,
          state: 'unlinked',
          reason: 'session_missing',
          generation: next.generation + 1
        })
      }
    return {
      ends,
      next: storedSchema.parse(own ? { ...end, state: 'failed', reason: 'wrong_account' } : end)
    }
  }

  function write(next: LinkRecord): void {
    const body = encode(next)
    writePrivateText(path, body, true)
    if (next.generation !== record.generation) ordinal = 0
    record = next
    published = body
  }

  /**
   * The stored text, when it is one that the core knows: the last one, or that of `unconfirmed`, whose write may have
   * held. It refuses anything else as damage. This is the last check that can refuse an operation.
   */
  function readKnown(unconfirmed?: LinkRecord): string | undefined {
    let current: string | undefined
    try {
      current = readPrivateText(path, RECORD_BYTES)
    } catch {
      throw damage()
    }
    if (current !== published && (!unconfirmed || current !== encode(unconfirmed))) throw damage()
    return current
  }

  /** Reads the record back and writes what is pending. */
  function recover(): void {
    if (!pending) return
    // An uncertain write of ours is now the known text, whatever is written next.
    published = readKnown(pending.next)
    store()
  }

  /**
   * Ends grants and writes the pending result. The grants to end are stored before any of them ends. Any failure leaves
   * the doubt in place, and none of them refuses the operation: its result is written later.
   */
  function store(): void {
    if (!pending) return
    const { next, ends } = overtaken(pending)
    const owed = unique([...next.ending, ...ends]).filter((binding) => !endedGrants.has(keyOf(binding)))
    if (owed.length) {
      pending = { next: storedSchema.parse({ ...next, ending: owed }), ends: [] }
      write(pending.next)
      for (const binding of owed) {
        options.onBindingInvalidated?.(binding)
        endedGrants.add(keyOf(binding))
      }
    }
    pending = { next: { ...next, ending: [] }, ends: [] }
    write(pending.next)
    pending = undefined
  }

  function publish(change: Partial<LinkRecord>, ends?: Binding): void {
    const next = storedSchema.parse({ ...record, ...change })
    if (!ends && encode(next) === encode(record)) return
    // Refused means nothing happened: the result is staged only once nothing can refuse it any more.
    published = readKnown(pending?.next)
    pending = { next, ends: ends ? [ends] : [] }
    if (next.state !== 'awaiting_scan') code = undefined
    store()
  }

  /** Runs one operation. An unexpected failure closes the link before anything else happens. */
  function guarded<T>(operation: () => T): T {
    try {
      return operation()
    } catch (error) {
      if (!(error instanceof LinkError)) pending ??= { next: record, ends: [] }
      throw error
    }
  }

  /** An attempt that ends without a confirmed account leaves no session behind. */
  function endAttempt(state: 'expired' | 'failed' | 'cancelled', reason: LinkReason): void {
    publish({ state, reason, expiresAt: null, cleanup: true })
  }

  // What was still owed when the core stopped ends now, or with the first recovery that can.
  if (record.ending.length) {
    pending = { next: record, ends: [] }
    try {
      recover()
    } catch {
      // Closed until then.
    }
  }
  if (record.state === 'awaiting_scan') endAttempt('failed', 'interrupted')

  const alive = (): boolean => runtime !== undefined && monotonic() - runtime.lastSeen < LINK_LOSS_MS
  const starting = (): boolean => monotonic() - startedAt < START_WAIT_MS

  /** An observation counts against the binding of the bridge that saw it, and against no other. */
  const about = (seen: Sync['account'], binding: LinkRecord): string | null =>
    seen && seen.attemptId === binding.attemptId && seen.generation === binding.generation ? seen.id : null

  /** The one place that opens the link: `run` and `online` both come from here. */
  function open(current: Runtime): boolean {
    return (
      pending === undefined &&
      current.judged &&
      current.compatible &&
      current.capable &&
      record.state === 'ready' &&
      !contradicted(record.binding) &&
      current.session === record.attemptId &&
      (about(current.account, record) ?? record.binding?.account) === record.binding?.account &&
      !options.hermesActive?.()
    )
  }

  /**
   * A bridge that runs now has shown the bound account, for this attempt and generation. Without one, `run` lets a
   * bridge start, and no grant is published and no turn, claim or acknowledgement admitted.
   */
  function confirmed(current: Runtime): boolean {
    return (
      current.phase === 'running' &&
      current.connected &&
      current.attemptId === record.attemptId &&
      current.generation === record.generation &&
      about(current.account, record) === record.binding?.account &&
      open(current)
    )
  }

  /** Both files are still the loaded ones. An own publication of unknown durability is not damage. */
  function filesIntact(): boolean {
    try {
      const stored = readPrivateText(path, RECORD_BYTES)
      const known = stored === published || (pending !== undefined && stored === encode(pending.next))
      return known && readPrivateText(tokenPath, 65) === token + '\n'
    } catch {
      return false
    }
  }

  /**
   * Damage is doubt: nothing is overwritten, the code is dropped, and the link answers again once both exact files are
   * back and `recover` has written the record.
   */
  function damage(): LinkError {
    pending ??= { next: record, ends: [] }
    if (runtime) runtime.judged = false
    suspect = true
    code = undefined
    return new LinkError(503, 'whatsapp_unavailable')
  }

  /** Every answer to the runtime and every owner result passes here first. */
  function requireIntact(): void {
    if (!filesIntact()) throw damage()
  }

  /** A contradiction noted against the stored binding ends it, through the same path as a recovery. */
  function settleContradictions(): void {
    if (!contradicted(record.binding)) return
    pending = { next: record, ends: [] }
    recover()
  }

  const ended = (end: { expiresAt: number; deadline: number }): boolean =>
    now().getTime() >= end.expiresAt || monotonic() >= end.deadline

  function refresh(): void {
    recover()
    settleContradictions()
    if (code && code !== 'expired' && ended(code)) code = 'expired'
    if (record.state !== 'awaiting_scan') return
    if (ended({ expiresAt: Date.parse(record.expiresAt!), deadline })) endAttempt('expired', 'timeout')
    else if (!alive()) endAttempt('failed', 'runtime_lost')
  }

  /**
   * A failed write of our own leaves the doubt in place, and the next synchronization tries again. A record that cannot
   * be read is refused.
   */
  function quietRefresh(): void {
    try {
      guarded(refresh)
    } catch (error) {
      if (error instanceof LinkError) throw error
    }
  }

  /** For callers without an answer of their own to refuse. Damage stays noted. */
  function tryRefresh(): void {
    try {
      requireIntact()
      quietRefresh()
    } catch {
      // Damage stays noted.
    }
  }

  function snapshot(): LinkView {
    const { state, reason, generation, attemptId, expiresAt } = record
    const account = record.binding?.account ?? null
    return {
      schemaVersion: 1,
      state,
      reason,
      generation,
      attemptId,
      expiresAt,
      online: runtime !== undefined && alive() && confirmed(runtime),
      account: isLinked(state) ? account : null
    }
  }

  function view(): LinkView {
    requireIntact()
    quietRefresh()
    return guarded(snapshot)
  }

  /** An owner's change. It starts from a recovered record or not at all. */
  function change(apply: () => void): LinkView {
    requireIntact()
    return guarded(() => {
      refresh()
      apply()
      return snapshot()
    })
  }

  function requireGeneration(input: unknown): void {
    if (parse(generationBody, input).expectedGeneration !== record.generation)
      throw new LinkError(409, 'stale_generation')
  }

  const pair = (input: unknown): LinkView =>
    change(() => {
      requireGeneration(input)
      if (record.state === 'awaiting_scan' || isLinked(record.state)) throw new LinkError(409, 'pairing_in_progress')
      if (options.hermesActive?.()) throw new LinkError(409, 'hermes_route_active')
      if (suspect || !alive() || !runtime!.compatible) throw new LinkError(409, 'runtime_absent')
      deadline = monotonic() + ATTEMPT_MS
      publish({
        state: 'awaiting_scan',
        reason: null,
        generation: record.generation + 1,
        attemptId: randomUUID(),
        expiresAt: new Date(now().getTime() + ATTEMPT_MS).toISOString(),
        bundleId: options.bundleId,
        cleanup: false
      })
    })

  function readCode(input: unknown) {
    requireIntact()
    guarded(refresh)
    const { attemptId } = parse(attemptBody, input)
    if (record.state !== 'awaiting_scan' || record.attemptId !== attemptId) throw new LinkError(410, 'code_expired')
    if (!code) throw new LinkError(409, 'code_pending')
    if (code === 'expired') throw new LinkError(410, 'code_expired')
    // Its bridge stops itself after this long without the core, so an unheard one may be gone.
    if (!pairing || monotonic() - pairing.at >= STOP_AFTER_MS) throw new LinkError(409, 'code_pending')
    return { size: code.size, modules: code.modules, expiresAt: new Date(code.expiresAt).toISOString() }
  }

  /** A cancel for an earlier attempt, or for one that has already ended, changes nothing. */
  const cancel = (input: unknown): LinkView =>
    change(() => {
      const { attemptId } = parse(attemptBody, input)
      if (record.attemptId === attemptId && (record.state === 'awaiting_scan' || record.state === 'linked_unapproved'))
        endAttempt('cancelled', 'owner_cancelled')
    })

  const confirm = (input: unknown): LinkView =>
    change(() => {
      const { attemptId } = parse(attemptBody, input)
      if (record.attemptId !== attemptId) throw new LinkError(409, 'stale_generation')
      if (record.state === 'linked_unapproved') publish({ state: 'ready' })
      else if (record.state !== 'ready') throw new LinkError(409, 'not_linked')
    })

  const unlink = (input: unknown): LinkView =>
    change(() => {
      requireGeneration(input)
      if (record.state === 'absent') return
      publish(
        {
          state: 'unlinked',
          reason: 'owner_cancelled',
          generation: record.generation + 1,
          expiresAt: null,
          binding: null,
          cleanup: true
        },
        record.binding ?? undefined
      )
    })

  function claim(runtimeId: string, arrived: number): Runtime {
    if (runtime?.id !== runtimeId)
      runtime = {
        id: runtimeId,
        lastSeen: arrived,
        judged: false,
        compatible: false,
        phase: 'idle',
        session: null,
        account: null,
        connected: false,
        attemptId: null,
        generation: null,
        capable: false,
        groups: false
      }
    return runtime
  }

  function grantedAccess(): AccessAnswer | undefined {
    try {
      const granted = options.access?.()
      return granted && { generation: record.binding!.generation, ...granted }
    } catch {
      // Closed: an answer without access holds no grant.
      return undefined
    }
  }

  const answer = (desired: LinkAnswer['desired']): LinkAnswer => {
    const access = desired === 'run' && runtime && confirmed(runtime) ? grantedAccess() : undefined
    return { desired, attemptId: record.attemptId, generation: record.generation, ...(access ? { access } : {}) }
  }

  /** Everything a synchronization changes in the record. */
  function judge(current: Runtime): void {
    refresh()
    if (current.compatible && record.state === 'absent') publish({ state: 'prepared' })
    if (current.compatible && isLinked(record.state)) publish({ bundleId: options.bundleId })
    if (!current.compatible && record.state === 'awaiting_scan') endAttempt('failed', 'bundle_mismatch')
  }

  /**
   * Whether this bridge ran for the binding that `held` keeps. A linked binding takes only its own attempt. One that no
   * later scan has confirmed also takes an earlier run, back to the generation at which the binding was made.
   */
  const ranFor = (seen: NonNullable<Sync['account']>, held: LinkRecord): boolean =>
    (seen.attemptId === held.attemptId && seen.generation === held.generation) ||
    (!isLinked(held.state) && seen.generation >= held.binding!.generation && seen.generation < held.generation)

  /**
   * A restored backup holds the binding but never the session, and may be older than the session on disk. Every record
   * that the core holds is judged, the stored one and the one still to be stored.
   */
  function noteContradictions({ session, account }: Sync): void {
    for (const held of [pending?.next, record]) {
      if (!held?.binding) continue
      // An ended run keeps no session, so only a linked binding can miss one. A session that was not read is no news.
      if (isLinked(held.state) && session !== 'unknown' && session !== held.attemptId) lost.add(keyOf(held.binding))
      if (account && account.id !== held.binding.account && ranFor(account, held)) {
        const key = keyOf(held.binding)
        refused.set(key, (refused.get(key) ?? new Set()).add(account.generation))
      }
    }
  }

  function desired(current: Runtime): LinkAnswer['desired'] {
    if (pending || !current.compatible || options.hermesActive?.()) return 'idle'
    if (record.cleanup) return 'unlink'
    if (record.state === 'awaiting_scan') return 'pair'
    return open(current) ? 'run' : 'idle'
  }

  /** A code is worth nothing once its bridge is gone or has connected. One that has expired stays expired. */
  function reportPairing(data: Sync, arrived: number): void {
    // Scanned or gone is a fact about the attempt: no later report takes it back.
    const past = pairing?.attemptId === record.attemptId && pairing.gone
    if (data.phase === 'pairing') {
      // A pairing report of another attempt or generation says nothing about this bridge.
      if (data.attemptId === null || data.attemptId !== record.attemptId || data.generation !== record.generation)
        return
      pairing = { attemptId: data.attemptId, at: arrived, gone: past || data.connected }
    } else if (pairing) pairing.gone = true
    if (pairing?.gone && code !== 'expired') code = undefined
  }

  /** The highest `seq` of every runtime since the start, so that no other one's arrival resets it. */
  const orders = new Map<string, number>()

  /**
   * A synchronization that cannot be read counts as far as its sender and `seq` can be: a later one of the lease holder,
   * or one that nobody can be told from, ends the holder's judgement.
   */
  function unreadable(input?: unknown): void {
    if (!runtime) return
    const sender = senderSchema.safeParse(input)
    if (sender.success) {
      const { runtimeId, seq } = sender.data
      if (runtimeId !== runtime.id) return
      if (seq !== undefined) {
        if (seq <= (orders.get(runtimeId) ?? 0)) return
        orders.set(runtimeId, seq)
      }
    }
    runtime.judged = false
  }

  function sync(input: unknown): LinkAnswer {
    const arrived = monotonic()
    const parsed = syncSchema.safeParse(input)
    if (parsed.success) {
      const { runtimeId, seq } = parsed.data
      const highest = orders.get(runtimeId)
      if (highest === undefined && orders.size >= MAX_RUNTIMES) throw new LinkError(409, 'runtime_conflict')
      // Overtaken on its way: it describes a moment before one that already arrived.
      if (highest !== undefined && seq <= highest) throw new LinkError(409, 'stale_event')
      orders.set(runtimeId, seq)
    }
    if (!parsed.success) {
      unreadable(input)
      throw new LinkError(400, 'invalid_body')
    }
    const { data } = parsed
    // A later synchronization of the holder overtakes its earlier judgement.
    if (runtime?.id === data.runtimeId) runtime.judged = false
    // Only the phase tells whether a bridge exists: a kept account outlives its bridge.
    const hasBridge = data.phase === 'pairing' || data.phase === 'running' || data.phase === 'stopping'
    if (starting() && !hasBridge) {
      requireIntact()
      // No answer for an account without a bridge: the runtime keeps it and reports it again.
      if (data.account !== null) throw new LinkError(503, 'starting')
      // No lease and no change: the bridge that may still be running has not reported yet.
      return answer('idle')
    }
    // Integrity comes before a lease conflict too.
    if (runtime && runtime.id !== data.runtimeId && alive()) {
      requireIntact()
      throw new LinkError(409, 'runtime_conflict')
    }
    // Noted before any recovery can write, so that none publishes what this report already contradicts.
    noteContradictions(data)
    // What a lost runtime left open ends first. Until it has, no other one gets a lease, and silence stays silence.
    if (runtime && !alive()) {
      requireIntact()
      try {
        guarded(refresh)
      } catch (error) {
        if (error instanceof LinkError) throw error
        return answer('idle')
      }
    }
    const current = claim(data.runtimeId, arrived)
    Object.assign(current, {
      lastSeen: arrived,
      judged: false,
      compatible: data.bundleId === options.bundleId && data.buildSha === options.buildSha,
      phase: data.phase,
      session: data.session,
      account: data.account,
      connected: data.connected,
      attemptId: data.attemptId,
      generation: data.generation,
      capable: names(data.capabilities, ADMISSION) || names(data.capabilities, CAPABILITIES),
      groups: names(data.capabilities, CAPABILITIES)
    })
    reportPairing(data, arrived)
    requireIntact()
    try {
      return guarded(() => {
        judge(current)
        current.judged = true
        suspect = false
        return answer(desired(current))
      })
    } catch (error) {
      if (error instanceof LinkError) throw error
      return answer('idle')
    }
  }

  function apply(data: z.infer<typeof eventSchema>, arrived: { wall: number; monotonic: number }): void {
    refresh()
    if (!runtime || runtime.id !== data.runtimeId || !alive()) throw new LinkError(409, 'runtime_conflict')
    if (!runtime.compatible) throw new LinkError(409, 'bundle_mismatch')
    const stale = () => new LinkError(409, 'stale_event')
    if (data.generation !== record.generation || data.attemptId !== record.attemptId) throw stale()
    switch (data.type) {
      case 'code':
        if (record.state !== 'awaiting_scan') throw stale()
        // Not heard of this bridge yet: the runtime sends the code again. Heard that it is gone: never.
        if (pairing?.attemptId !== record.attemptId) throw new LinkError(503, 'starting')
        if (pairing.gone) throw stale()
        {
          // Only a later code replaces one: a repeat extends nothing, and an earlier one never comes back.
          if (data.ordinal <= ordinal) return
          ordinal = data.ordinal
          // Both ends count from the arrival, on the core's own clocks: the wall one for the owner, the monotonic one
          // to decide. The reads behind it may have used them up.
          const next = {
            size: data.size,
            modules: data.modules,
            expiresAt: Math.min(arrived.wall + data.expiresInMs, Date.parse(record.expiresAt!)),
            deadline: arrived.monotonic + data.expiresInMs
          }
          code = ended(next) ? 'expired' : next
          return
        }
      case 'linked': {
        // A repeat after a lost answer changes nothing.
        if (isLinked(record.state) && record.binding!.account === data.account) return
        if (record.state !== 'awaiting_scan') throw stale()
        // The same account keeps its binding, identity and all. Another one ends it.
        const kept = record.binding?.account === data.account ? record.binding : undefined
        const made = { installationId: record.installationId, account: data.account, generation: record.generation }
        publish(
          { state: 'linked_unapproved', binding: kept ?? made, expiresAt: null },
          kept ? undefined : (record.binding ?? undefined)
        )
        return
      }
      case 'failed':
        if (record.state === 'awaiting_scan') endAttempt(data.reason === 'timeout' ? 'expired' : 'failed', data.reason)
        else if (record.state === 'ready') publish({ state: 'failed', reason: data.reason })
        else throw stale()
        return
      case 'unlinked':
        publish({ cleanup: false })
    }
  }

  function event(input: unknown): void {
    const arrived = { wall: now().getTime(), monotonic: monotonic() }
    const data = parse(eventSchema, input)
    // Not heard yet, so not refused for good: the runtime sends it again.
    if (starting() && runtime?.id !== data.runtimeId) throw new LinkError(503, 'starting')
    requireIntact()
    if (suspect) throw new LinkError(503, 'starting')
    guarded(() => apply(data, arrived))
  }

  /** The stored binding, for the keys of grants. Reading it judges nothing. */
  function binding(): (Binding & { ready: boolean; groups: boolean; supportsGroups: boolean }) | undefined {
    if (!record.binding) return undefined
    const ready = pending === undefined && record.state === 'ready'
    const supportsGroups = runtime?.groups === true
    // Group work only while this runtime could be given grants.
    const groups = supportsGroups && alive() && confirmed(runtime!)
    return { ...record.binding, ready, groups, supportsGroups }
  }

  /** The one check of the access routes: the current, fresh, judged runtime of an open link and this binding. */
  function admits(runtimeId: string, generation: number): 'ok' | 'runtime_conflict' | 'stale_binding' {
    if (runtime?.id !== runtimeId || !alive()) return 'runtime_conflict'
    try {
      requireIntact()
    } catch {
      return 'stale_binding'
    }
    quietRefresh()
    return confirmed(runtime) && record.binding!.generation === generation ? 'ok' : 'stale_binding'
  }

  return {
    binding,
    admits,
    /** The loaded link credential, for the one comparison with the other two. */
    credential: token,
    authorized(header: string | undefined): boolean {
      const candidate = header?.match(/^Bearer ([0-9a-f]{64})$/)?.[1]
      return candidate !== undefined && verifyStandaloneOwnerToken(token, candidate)
    },
    view,
    /**
     * A runtime is in contact or a pairing is open. A binding alone is not active, except in the start window, where
     * its bridge may still be running unheard.
     */
    active(): boolean {
      tryRefresh()
      return alive() || record.state === 'awaiting_scan' || (starting() && record.state === 'ready')
    },
    pair,
    code: readCode,
    cancel,
    confirm,
    unlink,
    sync,
    unreadable,
    event,
    /** Shutdown drops the code. */
    close(): void {
      code = undefined
    }
  }
}

export type WhatsAppLink = ReturnType<typeof createWhatsAppLink>
