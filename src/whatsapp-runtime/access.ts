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

// One running bridge's side of admission: the grant list to its gate, what the gate hands back to the core, and the
// one send of each reply (docs/trd/access-requests.md#turns-and-delivery). Nothing here is written anywhere.

const MAX_WAITING = 20
const MAX_CHATS = 4
/** A turn may queue behind the model deadline; any other route answers at once. */
const TURN_TIMEOUT_MS = 5 * 60_000

export interface AccessRelayOptions {
  runtimeId: string
  /** The parsed body of a 200 answer, or undefined. */
  request: (action: AccessAction, body: unknown, timeoutMs?: number) => Promise<unknown>
  post: (message: ToGate) => void
  send: (chat: string, text: string) => Promise<SendOutcome>
  /** The core saw this runtime recently enough to act on what it said. */
  fresh: () => boolean
}

type Message = Extract<FromGate, { type: 'message' }>
type Report = Omit<Extract<FromGate, { type: 'report' }>, 'type'>

export type AccessRelay = ReturnType<typeof createAccessRelay>

export function createAccessRelay(options: AccessRelayOptions) {
  let closed = false
  let seq = 0
  let generation: number | undefined
  let grants: AccessAnswer['grants'] = []
  /** Commands given to the gate, with its answer once there is one. */
  const commands = new Map<string, FromGate | undefined>()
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

  async function flushReports(): Promise<void> {
    if (reporting || generation === undefined || reports.length === 0) return
    reporting = true
    try {
      // A lost report returns with the sender's next message.
      await call('report', { reports: reports.splice(0, MAX_REPORTS) })
    } finally {
      reporting = false
    }
  }

  const keyOf = (type: 'load' | 'open', m: { requestId: string; epoch: number }) => `${type}:${m.requestId}:${m.epoch}`

  /** Each command reaches the gate once. A repeat means that the core has not had the answer. */
  function command(next: Command): void {
    const key = keyOf(next.type, next)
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
      if (closed) return
      const claim = claimedSchema.safeParse(await call('claim', key))
      if (!claim.success) return
      const { chat, epoch, text } = claim.data.delivery
      // The newest list, immediately before the send.
      const outcome = epoch === body.epoch && granted(chat, epoch) ? await options.send(chat, text) : 'failed'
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
      grants = access?.grants ?? []
      options.post({ type: 'grants', seq: ++seq, grants })
      for (const next of access?.commands ?? []) command(next)
      void flushReports()
    },
    /** A message from the gate. */
    receive(value: unknown): void {
      const parsed = fromGateSchema.safeParse(value)
      if (closed || !parsed.success) return
      const message = parsed.data
      if (message.type === 'report') {
        const { type: _type, ...report } = message
        reports.push(report)
        if (reports.length > MAX_REPORTS) reports.shift()
      } else if (message.type === 'loaded' || message.type === 'opened') {
        commands.set(keyOf(message.type === 'loaded' ? 'load' : 'open', message), message)
        void call('answer', { answer: message })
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
