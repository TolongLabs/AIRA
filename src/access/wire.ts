import { z } from 'zod'
import { fromGateSchema, toGateSchema } from './gate-protocol.js'

// The access data between the runtime and the core, over the link protocol
// (docs/trd/access-requests.md#runtime-connection).

export const ADMISSION = ['admission']
export const ACCESS_PATH = '/v3/aira/access/'
export const ACCESS_ACTIONS = ['report', 'answer', 'turn', 'claim', 'ack'] as const
export type AccessAction = (typeof ACCESS_ACTIONS)[number]
export const MAX_REPORTS = 50

const [grantsMessage, loadMessage, openMessage] = toGateSchema.options
const [reportMessage, turnMessage, , loadedMessage, openedMessage] = fromGateSchema.options

export const commandSchema = z.discriminatedUnion('type', [loadMessage, openMessage])
export type Command = z.infer<typeof commandSchema>
export type GateGrant = z.infer<typeof grantsMessage>['grants'][number]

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
const claimKey = { epoch: turnMessage.shape.epoch, mid: turnMessage.shape.mid, deliveryId: z.uuid() }

export const bodySchemas = {
  report: z.strictObject({
    ...envelope,
    reports: z
      .array(reportMessage.omit({ type: true, closes: true }))
      .min(1)
      .max(MAX_REPORTS)
  }),
  answer: z.strictObject({ ...envelope, answer: z.discriminatedUnion('type', [loadedMessage, openedMessage]) }),
  turn: z.strictObject({
    ...envelope,
    ...turnMessage.omit({ type: true }).shape,
    text: z.string().trim().min(1).max(turnMessage.shape.text.maxLength!)
  }),
  claim: z.strictObject({ ...envelope, ...claimKey }),
  ack: z.strictObject({ ...envelope, ...claimKey, outcome: z.enum(['confirmed', 'failed', 'unknown']) })
}

export const deliveriesSchema = z.object({ deliveries: z.array(z.object({ id: z.uuid() })).max(1) })
export const claimedSchema = z.object({
  delivery: z.object({ epoch: z.number().int().nonnegative(), chat: z.string(), text: z.string().min(1) })
})
