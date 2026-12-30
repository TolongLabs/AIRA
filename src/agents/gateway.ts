import { z } from 'zod'
import { isPrivateText } from './commands.js'
import type { AgentsService, Membership, Outbox } from './types.js'

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9._:@+-]+$/)
const person = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9._+-]+(?::[0-9]+)?@(?:lid|s\.whatsapp\.net)$/)
const group = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9._+-]+@g\.us$/)
const chat = z.union([person, group])
const quote = z.strictObject({ chat, quotedMid: id, quotedHash: z.string().regex(/^[0-9a-f]{64}$/) })
const ingress = z
  .strictObject({
    kind: z.enum(['dm', 'group']),
    chat,
    sender: person,
    mid: id,
    text: z.string().max(16384),
    provenance: z.enum(['authored', 'forwarded', 'transcript', 'unknown']),
    quotedMid: id.optional(),
    mentionsBot: z.boolean(),
    approvalOnly: z.literal(true).optional(),
    eventAtMs: z.number().int().positive().optional()
  })
  .refine((event) => (event.kind === 'group') === event.chat.endsWith('@g.us'))
const poll = z.strictObject({
  capabilities: z.strictObject({
    send: z.boolean(),
    mentions: z.boolean(),
    groups: z.boolean(),
    resolveLid: z.boolean()
  })
})
const claim = z.strictObject({ id })
const ack = z
  .strictObject({ id, chat, outcome: z.enum(['confirmed', 'failed', 'unknown']), nativeIds: z.array(id).max(16) })
  .refine((row) =>
    row.outcome === 'confirmed' ? row.nativeIds.length > 0 : row.outcome !== 'failed' || !row.nativeIds.length
  )
const members = z.strictObject({
  chat: group,
  name: z.string().max(400),
  members: z.array(z.strictObject({ id: person, alt: person.optional() })).max(4096)
})

/** The adapter is authenticated before the HTTP server reads a body. No validation details leave this door. */
export function createAgentsGateway(
  service: Pick<AgentsService, 'ingress' | 'poll'>,
  outbox: Pick<Outbox, 'claim' | 'ack' | 'quoted' | 'sessionless'>,
  membership: Pick<Membership, 'put'>,
  now: () => Date
) {
  /** `proved` runs for a valid poll only, before it is answered. */
  return async (action: string, body: unknown, proved?: () => void) => {
    switch (action) {
      case 'quote': {
        const data = quote.safeParse(body).data
        if (!data) return
        const is = outbox.quoted(data.chat, data.quotedMid, data.quotedHash)
        // An older adapter ignores the extra field and keeps the refusal.
        return is === 'agent' && outbox.sessionless(data.chat, data.quotedMid) ? { is, ordinary: true } : { is }
      }
      case 'ingress': {
        const data = ingress.safeParse(body).data
        if (!data) return
        const accepted = await service.ingress(data)
        // Never release a command or code to chat, whatever the adapter offered it as.
        const ordinary = data.approvalOnly && !accepted && !isPrivateText(data.text)
        return ordinary ? { accepted, ordinary } : { accepted }
      }
      case 'poll': {
        const data = poll.safeParse(body).data
        if (!data) return
        proved?.()
        return service.poll(data.capabilities)
      }
      case 'claim': {
        const data = claim.safeParse(body).data
        return data ? outbox.claim(data.id, now()) : undefined
      }
      case 'ack': {
        const data = ack.safeParse(body).data
        return data ? { accepted: outbox.ack(data.id, data.chat, data.outcome, data.nativeIds) } : undefined
      }
      case 'members': {
        const data = members.safeParse(body).data
        return data ? { accepted: membership.put(data.chat, data.name, data.members) } : undefined
      }
      default:
        return undefined
    }
  }
}

export type AgentsGateway = ReturnType<typeof createAgentsGateway>
