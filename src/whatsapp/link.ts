import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { readPrivateText, writePrivateText } from '../config/private-store.js'
import { ensurePrivateToken, verifyStandaloneOwnerToken } from '../config/standalone-owner.js'
import {
  accountSchema,
  bundleIdSchema,
  CODE_MAX_TTL_MS,
  eventSchema,
  LINK_LOSS_MS,
  LINK_TOKEN_FILE,
  type LinkAnswer,
  type LinkReason,
  type RuntimePhase,
  reasonSchema,
  syncSchema
} from './protocol.js'

// The core's side of the managed WhatsApp runtime (docs/trd/whatsapp-runtime.md#pairing-states).

const ATTEMPT_MS = 180_000
/** After its own start the core starts no bridge, so that one still running can report first. */
const START_WAIT_MS = 10_000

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
/** Each state has required fields. A record that breaks this is damaged and is never replaced. */
const storedSchema = recordSchema.refine((value) => {
  if (value.state === 'awaiting_scan') return value.attemptId !== null && value.expiresAt !== null
  return !isLinked(value.state) || (value.attemptId !== null && value.bundleId !== null && value.account !== null)
})
type LinkRecord = z.infer<typeof recordSchema>
export type LinkState = LinkRecord['state']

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

export interface LinkOptions {
  dataRoot: string
  bundleId: string
  buildSha: string
  now?: () => Date
  /** True while a Hermes route is connected. One installation uses one of the two. */
  hermesActive?: () => boolean
  /** Every grant of this binding ends. It runs before the new binding is stored. */
  onBindingInvalidated?: (binding: { installationId: string; account: string }) => void
}

interface Runtime {
  id: string
  lastSeen: number
  compatible: boolean
  phase: RuntimePhase
  account: string | null
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new LinkError(400, 'invalid_body')
  return parsed.data
}

const attemptBody = z.strictObject({ attemptId: z.uuid() })
const generationBody = z.strictObject({ expectedGeneration: z.number().int().nonnegative() })

export function createWhatsAppLink(options: LinkOptions) {
  const now = options.now ?? (() => new Date())
  const token = ensurePrivateToken(options.dataRoot, LINK_TOKEN_FILE)
  const path = join(options.dataRoot, 'standalone', 'whatsapp.json')
  let runtime: Runtime | undefined
  let code: { size: number; modules: string; expiresAt: number } | 'expired' | undefined
  /** The generation whose bridge reported another account. It holds even when the result cannot be stored. */
  let refused: number | undefined
  const startedAt = now().getTime()

  // The link credential must open nothing else.
  for (const other of ['owner.token', 'gateway.token']) {
    if (readPrivateText(join(options.dataRoot, 'standalone', other), 65)?.trim() === token)
      throw new Error('the link credential is not separate')
  }
  const stored = readPrivateText(path, 4096)
  let record: LinkRecord =
    stored === undefined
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
      : storedSchema.parse(JSON.parse(stored))

  function commit(change: Partial<LinkRecord>): void {
    const next = storedSchema.parse({ ...record, ...change })
    const body = JSON.stringify(next) + '\n'
    if (body === JSON.stringify(record) + '\n') return
    writePrivateText(path, body, true)
    record = next
    if (record.state !== 'awaiting_scan') code = undefined
  }

  function invalidate(): void {
    if (record.account !== null)
      options.onBindingInvalidated?.({ installationId: record.installationId, account: record.account })
  }

  /** An attempt that ends without a confirmed account leaves no session behind. */
  function endAttempt(state: 'expired' | 'failed' | 'cancelled', reason: LinkReason): void {
    commit({ state, reason, expiresAt: null, cleanup: true })
  }

  if (record.state === 'awaiting_scan') endAttempt('failed', 'interrupted')

  const alive = (): boolean => runtime !== undefined && now().getTime() - runtime.lastSeen < LINK_LOSS_MS

  function settle(): void {
    if (code && code !== 'expired' && now().getTime() >= code.expiresAt) code = 'expired'
    if (record.state !== 'awaiting_scan') return
    if (now().getTime() >= Date.parse(record.expiresAt!)) endAttempt('expired', 'timeout')
    else if (!alive()) endAttempt('failed', 'runtime_lost')
  }

  function view(): LinkView {
    settle()
    const { state, reason, generation, attemptId, expiresAt, account } = record
    return {
      schemaVersion: 1,
      state,
      reason,
      generation,
      attemptId,
      expiresAt,
      online: state === 'ready' && refused !== generation && alive() && runtime!.account === account,
      account: isLinked(state) ? account : null
    }
  }

  function requireGeneration(input: unknown): void {
    if (parse(generationBody, input).expectedGeneration !== record.generation)
      throw new LinkError(409, 'stale_generation')
  }

  function pair(input: unknown): LinkView {
    settle()
    requireGeneration(input)
    if (record.state === 'awaiting_scan' || isLinked(record.state)) throw new LinkError(409, 'pairing_in_progress')
    if (options.hermesActive?.()) throw new LinkError(409, 'hermes_route_active')
    if (!alive() || !runtime!.compatible) throw new LinkError(409, 'runtime_absent')
    commit({
      state: 'awaiting_scan',
      reason: null,
      generation: record.generation + 1,
      attemptId: randomUUID(),
      expiresAt: new Date(now().getTime() + ATTEMPT_MS).toISOString(),
      bundleId: options.bundleId,
      cleanup: false
    })
    return view()
  }

  function readCode(input: unknown) {
    settle()
    const { attemptId } = parse(attemptBody, input)
    if (record.state !== 'awaiting_scan' || record.attemptId !== attemptId) throw new LinkError(410, 'code_expired')
    if (!code) throw new LinkError(409, 'code_pending')
    if (code === 'expired') throw new LinkError(410, 'code_expired')
    return { size: code.size, modules: code.modules, expiresAt: new Date(code.expiresAt).toISOString() }
  }

  /** A cancel for an earlier attempt, or for one that has already ended, changes nothing. */
  function cancel(input: unknown): LinkView {
    settle()
    const { attemptId } = parse(attemptBody, input)
    if (record.attemptId === attemptId && (record.state === 'awaiting_scan' || record.state === 'linked_unapproved'))
      endAttempt('cancelled', 'owner_cancelled')
    return view()
  }

  function confirm(input: unknown): LinkView {
    settle()
    const { attemptId } = parse(attemptBody, input)
    if (record.attemptId !== attemptId) throw new LinkError(409, 'stale_generation')
    if (record.state === 'linked_unapproved') commit({ state: 'ready', reason: null })
    else if (record.state !== 'ready') throw new LinkError(409, 'not_linked')
    return view()
  }

  function unlink(input: unknown): LinkView {
    settle()
    requireGeneration(input)
    if (record.state === 'absent') return view()
    invalidate()
    commit({
      state: 'unlinked',
      reason: 'owner_cancelled',
      generation: record.generation + 1,
      expiresAt: null,
      account: null,
      cleanup: true
    })
    return view()
  }

  function claim(runtimeId: string): Runtime {
    if (runtime && runtime.id !== runtimeId && alive()) throw new LinkError(409, 'runtime_conflict')
    if (runtime?.id !== runtimeId)
      runtime = { id: runtimeId, lastSeen: now().getTime(), compatible: false, phase: 'idle', account: null }
    return runtime
  }

  function sync(input: unknown): LinkAnswer {
    const data = parse(syncSchema, input)
    // Judge the earlier runtime's silence before this contact refreshes it.
    settle()
    const current = claim(data.runtimeId)
    current.lastSeen = now().getTime()
    current.compatible = data.bundleId === options.bundleId && data.buildSha === options.buildSha
    current.phase = data.phase
    current.account = data.account
    if (current.compatible && record.state === 'absent') commit({ state: 'prepared' })
    // A restored backup holds the binding but never the session, and may be older than the session on disk.
    if (isLinked(record.state) && data.session !== record.attemptId) {
      invalidate()
      commit({
        state: 'unlinked',
        reason: 'session_missing',
        generation: record.generation + 1,
        expiresAt: null,
        account: null
      })
    }
    if (record.state === 'ready' && data.account !== null && data.account !== record.account)
      refused = record.generation
    if (record.state === 'ready' && refused === record.generation) {
      try {
        commit({ state: 'failed', reason: 'wrong_account' })
      } catch {
        // The answer below stops the bridge whether or not the result is stored.
      }
    }
    if (current.compatible && isLinked(record.state)) commit({ bundleId: options.bundleId })
    if (!current.compatible && record.state === 'awaiting_scan') endAttempt('failed', 'bundle_mismatch')
    return { desired: desired(current), attemptId: record.attemptId, generation: record.generation }
  }

  function desired(current: Runtime): LinkAnswer['desired'] {
    if (!current.compatible || options.hermesActive?.()) return 'idle'
    const hasBridge = current.phase === 'pairing' || current.phase === 'running'
    if (!hasBridge && now().getTime() - startedAt < START_WAIT_MS) return 'idle'
    if (record.cleanup) return 'unlink'
    if (record.state === 'awaiting_scan') return 'pair'
    return record.state === 'ready' && refused !== record.generation ? 'run' : 'idle'
  }

  function event(input: unknown): void {
    const data = parse(eventSchema, input)
    settle()
    if (!runtime || runtime.id !== data.runtimeId || !alive()) throw new LinkError(409, 'runtime_conflict')
    if (!runtime.compatible) throw new LinkError(409, 'bundle_mismatch')
    const stale = () => new LinkError(409, 'stale_event')
    if (data.generation !== record.generation || data.attemptId !== record.attemptId) throw stale()
    switch (data.type) {
      case 'code':
        if (record.state !== 'awaiting_scan') throw stale()
        {
          const expiresAt = Date.parse(data.expiresAt)
          if (expiresAt > now().getTime() + CODE_MAX_TTL_MS) throw new LinkError(400, 'invalid_body')
          // A repeat never extends a code, and an expired one stays forgotten.
          if (expiresAt <= now().getTime()) return
          if (code && code !== 'expired' && code.modules === data.modules) return
          code = {
            size: data.size,
            modules: data.modules,
            expiresAt: Math.min(expiresAt, Date.parse(record.expiresAt!))
          }
          return
        }
      case 'linked':
        // A repeat after a lost answer changes nothing.
        if ((record.state === 'linked_unapproved' || record.state === 'ready') && record.account === data.account)
          return
        if (record.state !== 'awaiting_scan') throw stale()
        if (record.account !== data.account) invalidate()
        commit({ state: 'linked_unapproved', account: data.account, expiresAt: null })
        return
      case 'failed':
        if (record.state === 'awaiting_scan') endAttempt(data.reason === 'timeout' ? 'expired' : 'failed', data.reason)
        else if (record.state === 'ready') commit({ state: 'failed', reason: data.reason })
        else throw stale()
        return
      case 'unlinked':
        commit({ cleanup: false })
    }
  }

  return {
    authorized(header: string | undefined): boolean {
      const candidate = header?.match(/^Bearer ([0-9a-f]{64})$/)?.[1]
      return candidate !== undefined && verifyStandaloneOwnerToken(token, candidate)
    },
    view,
    /** A runtime is in contact or a pairing is open. A binding alone is not active. */
    active(): boolean {
      settle()
      return alive() || record.state === 'awaiting_scan'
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
