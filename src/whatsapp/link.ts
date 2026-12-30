import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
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
/** Far more codes than one attempt can show. Beyond it no new one is taken. */
const MAX_CODES = 64

const recordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  installationId: z.string().regex(/^[0-9a-f]{32}$/),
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
  account: accountSchema.nullable(),
  /** The session still has to be deleted by the runtime. */
  cleanup: z.boolean()
})
const isLinked = (state: string): boolean => state === 'linked_unapproved' || state === 'ready'
/** A record that still holds an account, and so its grants: linked, or an ended run that kept it. */
const holdsAccount = (record: { state: string; account: string | null }): boolean =>
  record.account !== null && record.state !== 'awaiting_scan'
/** The fields each state allows. A record that breaks this is damaged and is never replaced. */
const storedSchema = recordSchema.refine((value) => {
  const { state, attemptId, bundleId, account, expiresAt, cleanup } = value
  const ended = state === 'expired' || state === 'failed' || state === 'cancelled' || state === 'unlinked'
  if ((value.reason !== null) !== ended || (expiresAt !== null) !== (state === 'awaiting_scan')) return false
  if (cleanup && !ended) return false
  if (state === 'absent' || state === 'prepared') return attemptId === null && bundleId === null && account === null
  if (state === 'unlinked') return account === null
  if (state === 'awaiting_scan') return attemptId !== null && bundleId !== null
  return ended ? attemptId !== null : attemptId !== null && bundleId !== null && account !== null
})
type LinkRecord = z.infer<typeof recordSchema>
export type LinkState = LinkRecord['state']
type Binding = { installationId: string; account: string; generation: number }
/** A record still to be stored, and the bindings whose grants all end before it is. */
type Plan = { next: LinkRecord; ends: Binding[] }
const keyOf = ({ installationId, account, generation }: Binding): string => `${installationId}:${account}:${generation}`
const unique = (bindings: Binding[]): Binding[] => [...new Map(bindings.map((b) => [keyOf(b), b])).values()]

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
  /** Every grant of this binding ends. It runs before the new binding is stored. */
  onBindingInvalidated?: (binding: Binding) => void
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
}

type Sync = z.infer<typeof syncSchema>

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new LinkError(400, 'invalid_body')
  return parsed.data
}

const attemptBody = z.strictObject({ attemptId: z.uuid() })
const generationBody = z.strictObject({ expectedGeneration: z.number().int().nonnegative() })
const encode = (record: LinkRecord): string => JSON.stringify(record) + '\n'

export function createWhatsAppLink(options: LinkOptions) {
  const now = options.now ?? (() => new Date())
  const monotonic = options.monotonic ?? (() => performance.now())
  const path = join(options.dataRoot, 'standalone', 'whatsapp.json')
  const tokenPath = join(options.dataRoot, 'standalone', LINK_TOKEN_FILE)
  // A stored binding without its credential is damage: a new one would hide that.
  if (readPrivateText(path, 4096) !== undefined && readPrivateText(tokenPath, 65) === undefined)
    throw new Error('the link credential of a stored binding is missing')
  // Each is checked for its exact form, and no two may be equal: the link credential must open nothing else.
  const tokens = ['owner.token', 'gateway.token', LINK_TOKEN_FILE].map((name) =>
    ensurePrivateToken(options.dataRoot, name)
  )
  if (new Set(tokens).size !== tokens.length) throw new CredentialsNotSeparate()
  const token = tokens[2]!
  const startedAt = monotonic()

  /** The exact text last known to be stored. */
  let published = readPrivateText(path, 4096)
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
          account: null,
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
  // Contradictions, by generation. They are noted before anything that can fail, and only a new pairing moves past.
  /** A bridge showed another account. */
  let refused: number | undefined
  /** The runtime has no session of the linked attempt. */
  let lost: number | undefined
  /** The monotonic end of the open attempt, so that a changed wall clock never extends it. */
  let deadline = Number.POSITIVE_INFINITY
  let runtime: Runtime | undefined
  let code: { size: number; modules: string; expiresAt: number; deadline: number } | 'expired' | undefined
  const shown = new Set<string>()
  /** The last word on the pairing bridge of an attempt: when it was reported, and whether it is past showing codes. */
  let pairing: { attemptId: string; at: number; gone: boolean } | undefined

  /**
   * The same result, unless a noted contradiction has overtaken it: that ends the linked binding, stored or pending, so
   * that no state is published which is already known to be wrong. A missing session outranks a wrong account.
   */
  function overtaken(plan: Plan): Plan {
    const { next } = plan
    const linked = holdsAccount(next)
      ? next
      : holdsAccount(record) && next.generation === record.generation
        ? record
        : undefined
    if (!linked || (lost !== linked.generation && refused !== linked.generation)) return plan
    const { installationId, account, generation } = linked
    const ends = unique([...plan.ends, { installationId, account: account!, generation }])
    const end = { ...next, expiresAt: null, account: null }
    return {
      ends,
      next: storedSchema.parse(
        lost === linked.generation
          ? { ...end, state: 'unlinked', reason: 'session_missing', generation: linked.generation + 1 }
          : { ...end, state: 'failed', reason: 'wrong_account' }
      )
    }
  }

  /** Reads the record back, ends grants, and writes the pending result. Any failure leaves the doubt in place. */
  function recover(): void {
    if (!pending) return
    const current = readPrivateText(path, 4096)
    if (current !== published && current !== encode(pending.next))
      throw new Error('the stored record is not the known one')
    // An uncertain write of ours is now the known text, whatever is written next.
    published = current
    pending = overtaken(pending)
    const { next, ends } = pending
    for (const binding of ends) {
      if (endedGrants.has(keyOf(binding))) continue
      options.onBindingInvalidated?.(binding)
      endedGrants.add(keyOf(binding))
    }
    const body = encode(next)
    writePrivateText(path, body, true)
    if (next.generation !== record.generation) shown.clear()
    record = next
    published = body
    pending = undefined
  }

  function publish(change: Partial<LinkRecord>, ends?: Binding): void {
    const next = storedSchema.parse({ ...record, ...change })
    if (!ends && encode(next) === encode(record)) return
    pending = { next, ends: ends ? [ends] : [] }
    if (next.state !== 'awaiting_scan') code = undefined
    recover()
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

  const binding = (): Binding | undefined =>
    record.account === null
      ? undefined
      : { installationId: record.installationId, account: record.account, generation: record.generation }

  /** An attempt that ends without a confirmed account leaves no session behind. */
  function endAttempt(state: 'expired' | 'failed' | 'cancelled', reason: LinkReason): void {
    publish({ state, reason, expiresAt: null, cleanup: true })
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
      record.state === 'ready' &&
      refused !== record.generation &&
      lost !== record.generation &&
      current.session === record.attemptId &&
      (about(current.account, record) ?? record.account) === record.account &&
      !options.hermesActive?.()
    )
  }

  /** Both files are still the loaded ones. An own publication of unknown durability is not damage. */
  function filesIntact(): boolean {
    try {
      const stored = readPrivateText(path, 4096)
      const known = stored === published || (pending !== undefined && stored === encode(pending.next))
      return known && readPrivateText(tokenPath, 65) === token + '\n'
    } catch {
      return false
    }
  }

  /**
   * Every answer to the runtime and every owner result passes here first. Damage is doubt: nothing is overwritten, the
   * code is dropped, and the link answers again once both exact files are back and `recover` has written the record.
   */
  function requireIntact(): void {
    if (filesIntact()) return
    pending ??= { next: record, ends: [] }
    if (runtime) runtime.judged = false
    suspect = true
    code = undefined
    throw new LinkError(503, 'whatsapp_unavailable')
  }

  /** A contradiction noted against the stored binding ends it, through the same path as a recovery. */
  function settleContradictions(): void {
    if (!holdsAccount(record) || (lost !== record.generation && refused !== record.generation)) return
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

  /** A failure of our own leaves the doubt in place. The next synchronization tries again. */
  function quietRefresh(): void {
    try {
      guarded(refresh)
    } catch {
      // Closed.
    }
  }

  /** For callers without an answer of their own to refuse. Damage stays noted. */
  function tryRefresh(): void {
    try {
      requireIntact()
    } catch {
      return
    }
    quietRefresh()
  }

  function snapshot(): LinkView {
    const { state, reason, generation, attemptId, expiresAt, account } = record
    return {
      schemaVersion: 1,
      state,
      reason,
      generation,
      attemptId,
      expiresAt,
      online:
        runtime !== undefined &&
        alive() &&
        runtime.phase === 'running' &&
        runtime.connected &&
        about(runtime.account, record) === account &&
        open(runtime),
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
          account: null,
          cleanup: true
        },
        binding()
      )
    })

  function claim(runtimeId: string): Runtime {
    if (runtime?.id !== runtimeId)
      runtime = {
        id: runtimeId,
        lastSeen: monotonic(),
        judged: false,
        compatible: false,
        phase: 'idle',
        session: null,
        account: null,
        connected: false
      }
    return runtime
  }

  const answer = (desired: LinkAnswer['desired']): LinkAnswer => ({
    desired,
    attemptId: record.attemptId,
    generation: record.generation
  })

  /** Everything a synchronization changes in the record. */
  function judge(current: Runtime): void {
    refresh()
    if (current.compatible && record.state === 'absent') publish({ state: 'prepared' })
    if (current.compatible && isLinked(record.state)) publish({ bundleId: options.bundleId })
    if (!current.compatible && record.state === 'awaiting_scan') endAttempt('failed', 'bundle_mismatch')
  }

  /** A restored backup holds the binding but never the session, and may be older than the session on disk. */
  function noteContradictions(data: Sync): void {
    const linked = pending && holdsAccount(pending.next) ? pending.next : record
    if (!holdsAccount(linked)) return
    // An ended run keeps no session, so only a linked binding can miss one.
    if (isLinked(linked.state) && data.session !== linked.attemptId) lost = linked.generation
    if ((about(data.account, linked) ?? linked.account) !== linked.account) refused = linked.generation
  }

  function desired(current: Runtime): LinkAnswer['desired'] {
    if (pending || !current.compatible || options.hermesActive?.()) return 'idle'
    if (record.cleanup) return 'unlink'
    if (record.state === 'awaiting_scan') return 'pair'
    return open(current) ? 'run' : 'idle'
  }

  /** A code is worth nothing once its bridge is gone or has connected. One that has expired stays expired. */
  function reportPairing(data: Sync): void {
    if (data.phase === 'pairing' && data.attemptId !== null && data.attemptId === record.attemptId)
      pairing = { attemptId: data.attemptId, at: monotonic(), gone: data.connected }
    else if (pairing) pairing.gone = true
    if (pairing?.gone && code !== 'expired') code = undefined
  }

  function sync(input: unknown): LinkAnswer {
    const parsed = syncSchema.safeParse(input)
    // A later synchronization overtakes the earlier judgement, also one that cannot be read.
    if (runtime && (!parsed.success || parsed.data.runtimeId === runtime.id)) runtime.judged = false
    if (!parsed.success) throw new LinkError(400, 'invalid_body')
    const { data } = parsed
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
      } catch {
        return answer('idle')
      }
    }
    const current = claim(data.runtimeId)
    Object.assign(current, {
      lastSeen: monotonic(),
      judged: false,
      compatible: data.bundleId === options.bundleId && data.buildSha === options.buildSha,
      phase: data.phase,
      session: data.session,
      account: data.account,
      connected: data.connected
    })
    reportPairing(data)
    requireIntact()
    try {
      return guarded(() => {
        judge(current)
        current.judged = true
        suspect = false
        return answer(desired(current))
      })
    } catch {
      return answer('idle')
    }
  }

  function apply(data: z.infer<typeof eventSchema>): void {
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
          // A code is taken once: a repeat extends nothing, and an earlier one never comes back.
          const print = createHash('sha256').update(data.modules).digest('hex')
          if (shown.has(print) || shown.size >= MAX_CODES) return
          shown.add(print)
          // Both ends come from the core's own clocks: the wall one for the owner, the monotonic one to decide.
          code = {
            size: data.size,
            modules: data.modules,
            expiresAt: Math.min(now().getTime() + data.expiresInMs, Date.parse(record.expiresAt!)),
            deadline: monotonic() + data.expiresInMs
          }
          return
        }
      case 'linked':
        // A repeat after a lost answer changes nothing.
        if (isLinked(record.state) && record.account === data.account) return
        if (record.state !== 'awaiting_scan') throw stale()
        publish(
          { state: 'linked_unapproved', account: data.account, expiresAt: null },
          record.account === data.account ? undefined : binding()
        )
        return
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
    const data = parse(eventSchema, input)
    // Not heard yet, so not refused for good: the runtime sends it again.
    if (starting() && runtime?.id !== data.runtimeId) throw new LinkError(503, 'starting')
    requireIntact()
    if (suspect) throw new LinkError(503, 'starting')
    guarded(() => apply(data))
  }

  return {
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
    event,
    /** Shutdown drops the code. */
    close(): void {
      code = undefined
    }
  }
}

export type WhatsAppLink = ReturnType<typeof createWhatsAppLink>
