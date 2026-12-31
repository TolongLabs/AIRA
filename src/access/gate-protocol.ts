import { z } from 'zod'

// The private process channel between the runtime and the gate inside the bridge
// (docs/trd/access-requests.md#bridge-gate). The gate validates the same shapes by hand.

export const MAX_GRANTS = 500
/** The longest text the gateway accepts for one turn. */
export const MAX_TEXT = 32_768

const phone = z.string().regex(/^[0-9]{5,20}@s\.whatsapp\.net$/)
const lid = z.string().regex(/^[0-9]{5,20}@lid$/)
const address = z.union([phone, lid])
const group = z.string().regex(/^[0-9]{5,20}(-[0-9]{5,20})?@g\.us$/)
const requestId = z.string().min(1).max(64)
const epoch = z.number().int().nonnegative()
const seconds = z.number().int().positive()
const mid = z.string().min(1).max(200)
/** A grant or a load names a person by phone and LID, or a group by its address alone. */
const direct = { kind: z.literal('dm'), address: phone, lid: lid.nullable() }
const mentioned = { kind: z.literal('group'), address: group, lid: z.null() }
const granted = { epoch, cutoff: seconds }
const loaded = { type: z.literal('load'), requestId, epoch }
const seen = z.strictObject({ serverTime: seconds, localAt: z.number().int().nonnegative() })

export const toGateSchema = z.union([
  z.strictObject({
    type: z.literal('grants'),
    seq: z.number().int().nonnegative(),
    grants: z
      .array(
        z.discriminatedUnion('kind', [
          z.strictObject({ ...direct, ...granted }),
          z.strictObject({ ...mentioned, ...granted })
        ])
      )
      .max(MAX_GRANTS)
  }),
  z.discriminatedUnion('kind', [z.strictObject({ ...loaded, ...direct }), z.strictObject({ ...loaded, ...mentioned })]),
  z.strictObject({ type: z.literal('open'), requestId, epoch, cutoff: seconds })
])
export type ToGate = z.infer<typeof toGateSchema>

const reported = { type: z.literal('report'), mid, sentAt: seconds }
export const directReport = z.strictObject({
  ...reported,
  kind: z.literal('dm'),
  address,
  twin: address.optional(),
  /** The session's own records contradict the pair of this event. */
  conflict: z.literal(true).optional(),
  name: z.string().min(1).max(160).optional(),
  /** The grants that this event is evidence against. The runtime closes them and does not pass this on. */
  closes: z.array(z.strictObject({ address, epoch })).min(1).max(MAX_GRANTS).optional()
})
/** No sender and no text. `name` is added by the runtime, never by the gate. */
export const groupReport = z.strictObject({
  ...reported,
  kind: z.literal('group'),
  address: group,
  event: z.enum(['join', 'mention', 'removed']),
  name: z.string().min(1).max(160).optional()
})

const said = { type: z.literal('message'), mid, sentAt: seconds, epoch, text: z.string().min(1).max(MAX_TEXT) }
export const directMessage = z.strictObject({ ...said, kind: z.literal('dm'), chat: address, sender: address })
export const groupMessage = z.strictObject({
  ...said,
  kind: z.literal('group'),
  chat: group,
  sender: address,
  twin: address.optional()
})

export const fromGateSchema = z.union([
  directReport,
  groupReport,
  directMessage,
  groupMessage,
  z.strictObject({ type: z.literal('seen'), ...seen.shape }),
  z.strictObject({
    type: z.literal('loaded'),
    requestId,
    epoch,
    clock: z.number().int().nonnegative(),
    seen: seen.nullable()
  }),
  z.strictObject({ type: z.literal('opened'), requestId, epoch })
])
export type FromGate = z.infer<typeof fromGateSchema>
