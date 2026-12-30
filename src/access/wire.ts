import { z } from 'zod'
import {
  directMessage,
  directReport,
  fromGateSchema,
  groupMessage,
  groupReport,
  MAX_TEXT,
  toGateSchema
} from './gate-protocol.js'

// The access data between the runtime and the core, over the link protocol
// (docs/trd/access-requests.md#runtime-connection).

/** What a runtime names: direct chats only, or direct chats and groups. */
export const ADMISSION = ['admission']
export const CAPABILITIES = ['admission', 'groups']
export const ACCESS_PATH = '/v3/aira/access/'
export const ACCESS_ACTIONS = ['report', 'answer', 'turn', 'claim', 'ack'] as const
export type AccessAction = (typeof ACCESS_ACTIONS)[number]
export const MAX_REPORTS = 50

const [grantsMessage, loadMessage, openMessage] = toGateSchema.options
const [, , , , , loadedMessage, openedMessage] = fromGateSchema.options

export const commandSchema = z.union([loadMessage, openMessage])
export type Command = z.infer<typeof commandSchema>
export type GateGrant = z.infer<typeof grantsMessage>['grants'][number]

/** The runtime could not verify the group of a `load`. */
const unverifiedAnswer = z.strictObject({
  type: z.literal('unverified'),
  requestId: openedMessage.shape.requestId,
  epoch: openedMessage.shape.epoch
})
export const answerSchema = z.discriminatedUnion('type', [loadedMessage, openedMessage, unverifiedAnswer])
export type GateAnswer = z.infer<typeof answerSchema>

/** What a `run` answer holds. */
export const accessSchema = z.strictObject({
  generation: z.number().int().nonnegative(),
  grants: grantsMessage.shape.grants,
  commands: z.array(commandSchema)
})
export type AccessAnswer = z.infer<typeof accessSchema>

const envelope = {
  schemaVersion: z.literal(3),
  runtimeId: z.uuid(),
  generation: z.number().int().nonnegative()
}
const claimKey = { epoch: directMessage.shape.epoch, mid: directMessage.shape.mid, deliveryId: z.uuid() }
const turnText = z.string().trim().min(1).max(MAX_TEXT)

export const bodySchemas = {
  report: z.strictObject({
    ...envelope,
    reports: z
      .array(
        z.discriminatedUnion('kind', [
          directReport.omit({ type: true, closes: true }),
          // `unverified` is the runtime's own: a membership check found the account gone. The gate never sends it.
          groupReport.omit({ type: true }).extend({ event: z.enum(['join', 'mention', 'removed', 'unverified']) })
        ])
      )
      .min(1)
      .max(MAX_REPORTS)
  }),
  answer: z.strictObject({ ...envelope, answer: answerSchema }),
  turn: z.discriminatedUnion('kind', [
    z.strictObject({ ...envelope, ...directMessage.omit({ type: true }).shape, text: turnText }),
    z.strictObject({ ...envelope, ...groupMessage.omit({ type: true }).shape, text: turnText })
  ]),
  claim: z.strictObject({ ...envelope, ...claimKey }),
  ack: z.strictObject({ ...envelope, ...claimKey, outcome: z.enum(['confirmed', 'failed', 'unknown']) })
}

export const deliveriesSchema = z.object({ deliveries: z.array(z.object({ id: z.uuid() })).max(1) })
export const claimedSchema = z.object({
  delivery: z.object({ epoch: z.number().int().nonnegative(), chat: z.string(), text: z.string().min(1) })
})
