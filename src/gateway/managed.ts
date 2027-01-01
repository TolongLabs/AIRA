import { z } from 'zod'
import type { CommandChannel } from '../access/commands.js'
import { managedRouteId } from '../access/route-id.js'
import type { Access } from '../access/service.js'
import type { AccessAction } from '../access/wire.js'
import { bodySchemas } from '../access/wire.js'
import type { Logger } from '../records/logger.js'
import type { Storage } from '../storage/database.js'
import type { TurnService } from '../turn/pipeline.js'
import type { WhatsAppLink } from '../whatsapp/link.js'
import { PORTABLE_REMINDER_PREFIX } from './reminder-scope.js'
import { asTurn } from './standalone.js'
import { createStandaloneDeliveryLedger, typedAnswer } from './standalone-delivery.js'

// The access routes of the managed runtime: admission, then the typed text pipeline and its delivery ledger
// (docs/trd/access-requests.md#turns-and-delivery). Nothing here logs an address, a message id or text.

export interface ManagedGatewayOptions {
  storage: Storage
  link: WhatsAppLink
  access: Access
  commands: CommandChannel
  turns: () => TurnService
  /** A model is applied and runs. */
  modelReady: () => boolean
  logger: Logger
  now?: () => Date
}

interface Answer {
  status: number
  body: unknown
}

/** Far more than the deliveries that can wait for their claim. */
const ISSUED = 5000

const ok = (body: Record<string, unknown>): Answer => ({ status: 200, body })
const refused = (status: number, code: string): Answer => ({ status, body: { error: { code } } })
const silent = () => ok({ schemaVersion: 3, disposition: 'no_reply', deliveries: [] })

export type ManagedGateway = ReturnType<typeof createManagedGateway>

export function createManagedGateway(options: ManagedGatewayOptions) {
  const { access, link, storage } = options

  const routeId = (): string | null => {
    const binding = link.binding()
    return binding?.ready ? managedRouteId(binding) : null
  }
  const ledger = createStandaloneDeliveryLedger(storage, { currentRoute: routeId, now: options.now })
  /**
   * The epoch under which each delivery was made, oldest first. The runtime claims right after its turn, so this is
   * not stored: after a restart of the core no earlier delivery is claimed.
   */
  const issued = new Map<string, number>()

  /** The open grant of this chat at this epoch, on the current route. */
  const granted = (chatId: string, epoch: number) => {
    const grant = access.grant(chatId)
    return grant?.epoch === epoch ? grant : undefined
  }

  async function turn(data: z.output<(typeof bodySchemas)['turn']>): Promise<Answer> {
    const { schemaVersion: _version, runtimeId: _runtime, text, ...admission } = data
    if (!options.modelReady()) return refused(503, 'model_setup_required')
    if (data.mid.startsWith(PORTABLE_REMINDER_PREFIX)) return refused(400, 'invalid_body')
    // Every check and the replay mark, before any other write. A repeat passes only for a message a crash left.
    const admitted = access.admit(admission, (db, chatId, sender) =>
      options.turns().mayRepeat(db, { chatId, mid: data.mid, sender })
    )
    if (!admitted.ok) {
      if (admitted.code === 'access_unavailable') return refused(503, admitted.code)
      // A repeat starts no turn and issues nothing; no other refusal says more than that.
      return silent()
    }
    const route = routeId()
    if (!route) return silent()
    const request = asTurn({
      platform: 'whatsapp',
      kind: data.kind,
      chat: admitted.chat,
      sender: admitted.sender,
      mid: data.mid,
      text
    })
    const { allowedAs } = admitted
    const reply = await options.turns().handle({
      ...request,
      typedRouteId: route,
      grantEpoch: admitted.epoch,
      ...(allowedAs ? { allowedAs } : {})
    })
    const binding =
      reply.turnId && granted(admitted.chatId, admitted.epoch)
        ? { routeId: route, chatId: admitted.chatId, mid: data.mid, turnId: reply.turnId }
        : null
    const answer = typedAnswer(ledger, binding, reply.replayed)
    for (const { id } of answer.deliveries) issued.set(id, admitted.epoch)
    while (issued.size > ISSUED) issued.delete(issued.keys().next().value!)
    return ok({ schemaVersion: 3, ...answer })
  }

  /** The delivery of this message on the current route, while its grant is the one the runtime names. */
  function delivery(input: { epoch: number; mid: string; deliveryId: string }) {
    const route = routeId()
    if (!route) return undefined
    const chatId = storage.read((db) =>
      db
        .prepare('SELECT chat_id FROM standalone_delivery WHERE delivery_id = ? AND route_id = ? AND inbound_mid = ?')
        .pluck()
        .get(input.deliveryId, route, input.mid)
    ) as string | undefined
    const grant = chatId === undefined ? undefined : granted(chatId, input.epoch)
    if (!grant) return undefined
    return { grant, key: { routeId: route, chatId: grant.chatId, mid: input.mid, id: input.deliveryId } }
  }

  async function run(action: AccessAction, input: unknown): Promise<Answer> {
    const parsed = bodySchemas[action].safeParse(input)
    if (!parsed.success) return refused(400, 'invalid_body')
    const verdict = link.admits(parsed.data.runtimeId, parsed.data.generation)
    if (verdict !== 'ok') return refused(409, verdict)

    if (action === 'report') {
      const { reports } = parsed.data as z.output<(typeof bodySchemas)['report']>
      // Every report is tried. One that could not be judged keeps the runtime sending.
      const outcomes = reports.map((report) => {
        try {
          return access.report(report)
        } catch {
          options.logger.error('access.route_failed', { action })
          return 'failed'
        }
      })
      if (outcomes.includes('failed')) return refused(500, 'gateway_failed')
      if (outcomes.includes('unapplied')) return refused(503, 'access_unavailable')
      return ok({ schemaVersion: 3, accepted: true })
    }
    if (action === 'answer') {
      const { answer } = parsed.data as z.output<(typeof bodySchemas)['answer']>
      return ok({ schemaVersion: 3, accepted: options.commands.answer(answer) })
    }
    if (action === 'turn') return turn(parsed.data as z.output<(typeof bodySchemas)['turn']>)
    if (action === 'claim') {
      const data = parsed.data as z.output<(typeof bodySchemas)['claim']>
      const found = delivery(data)
      const claimed = found && issued.get(data.deliveryId) === data.epoch ? ledger.claim(found.key) : undefined
      if (!found || claimed?.kind !== 'text') return refused(409, 'delivery_unavailable')
      const { epoch, address } = found.grant
      return ok({ schemaVersion: 3, delivery: { epoch, chat: address, text: claimed.text } })
    }
    const data = parsed.data as z.output<(typeof bodySchemas)['ack']>
    const found = delivery(data)
    if (!found || !ledger.ack({ ...found.key, outcome: data.outcome })) return refused(409, 'delivery_unavailable')
    return ok({ schemaVersion: 3, accepted: true })
  }

  return {
    async handle(action: AccessAction, input: unknown): Promise<Answer> {
      try {
        return await run(action, input)
      } catch {
        // The error can quote the message, so only the action is written.
        options.logger.error('access.route_failed', { action })
        return refused(500, 'gateway_failed')
      }
    },
    /** For the turn pipeline: false for another managed route than the current one, or another epoch of the grant. */
    mayRun(chatId: string, route: string, epoch: number | undefined): boolean {
      return route === routeId() && epoch !== undefined && granted(chatId, epoch) !== undefined
    }
  }
}
