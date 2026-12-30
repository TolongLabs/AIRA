import { z } from 'zod'

// The private process channel between the runtime and the gate inside the bridge
// (docs/trd/access-requests.md#bridge-gate). The gate validates the same shapes by hand.

export const MAX_GRANTS = 500
/** The longest text the gateway accepts for one turn. */
export const MAX_TEXT = 32_768

const phone = z.string().regex(/^[0-9]{5,20}@s\.whatsapp\.net$/)
const lid = z.string().regex(/^[0-9]{5,20}@lid$/)
const address = z.union([phone, lid])
const requestId = z.string().min(1).max(64)
const epoch = z.number().int().nonnegative()
const seconds = z.number().int().positive()
const mid = z.string().min(1).max(200)
const seen = z.strictObject({ serverTime: seconds, localAt: z.number().int().nonnegative() })

export const toGateSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('grants'),
    seq: z.number().int().nonnegative(),
    grants: z
      .array(z.strictObject({ kind: z.literal('dm'), address: phone, lid: lid.nullable(), epoch, cutoff: seconds }))
      .max(MAX_GRANTS)
  }),
  z.strictObject({
    type: z.literal('load'),
    requestId,
    epoch,
    kind: z.literal('dm'),
    address: phone,
    lid: lid.nullable()
  }),
  z.strictObject({ type: z.literal('open'), requestId, epoch, cutoff: seconds })
])
export type ToGate = z.infer<typeof toGateSchema>

export const fromGateSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('report'),
    kind: z.literal('dm'),
    address,
    twin: address.optional(),
    mid,
    sentAt: seconds,
    name: z.string().min(1).max(160).optional(),
    /** The grants that this event is evidence against. The runtime closes them and does not pass this on. */
    closes: z.array(z.strictObject({ address, epoch })).min(1).max(MAX_GRANTS).optional()
  }),
  z.strictObject({
    type: z.literal('message'),
    kind: z.literal('dm'),
    chat: address,
    sender: address,
    mid,
    sentAt: seconds,
    epoch,
    text: z.string().min(1).max(MAX_TEXT)
  }),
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
