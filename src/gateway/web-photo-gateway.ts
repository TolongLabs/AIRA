import type { IncomingMessage } from 'node:http'
import { z } from 'zod'
import { getChatByWaId } from '../settings/chats.js'
import { recordOrdinaryTextReceipt } from '../storage/assistant-quote.js'
import type { Storage } from '../storage/database.js'
import type { PhotoBinding } from '../storage/web-photo.js'
import { PORTABLE_REMINDER_PREFIX } from './reminder-scope.js'
import type { createPhotoDelivery } from './web-photo-delivery.js'

export type PhotoAction = 'ingress' | 'resume' | 'claim' | 'ack' | 'ordinary-text-receipt'

const identifier = z.string().regex(/^[A-Za-z0-9@._:+-]{1,256}$/)
const bindingBody = z.strictObject({
  schemaVersion: z.literal(3),
  routeId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  profile: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  platform: z.literal('whatsapp'),
  kind: z.enum(['dm', 'group']),
  chat: identifier,
  sender: identifier,
  mid: identifier.refine((mid) => !mid.startsWith(PORTABLE_REMINDER_PREFIX))
})
const ingressBody = bindingBody.extend({
  text: z.string().max(32_768),
  eventAtMs: z.number().int().positive().optional(),
  provenance: z.enum(['authored', 'quoted', 'forwarded', 'transcript', 'unknown']),
  quote: z
    .strictObject({ text: z.string().min(1).max(32_768), id: identifier.optional(), ofAira: z.boolean() })
    .optional()
})
const sha256 = z.string().regex(/^[0-9a-f]{64}$/)
const ordinaryReceiptBody = bindingBody.extend({
  bubbleIndex: z.number().int().min(0).max(31),
  nativeMid: identifier.refine((mid) => !mid.startsWith(PORTABLE_REMINDER_PREFIX)),
  sourceSha256: sha256,
  textSha256: sha256,
  previewSha256: sha256
})
const claimBody = bindingBody.extend({ id: identifier })
const ackBody = claimBody
  .extend({
    outcome: z.enum(['confirmed', 'failed', 'unknown']),
    nativeId: identifier.optional(),
    textReceipts: z
      .array(
        z.strictObject({
          nativeMid: identifier.refine((mid) => !mid.startsWith(PORTABLE_REMINDER_PREFIX)),
          bubbleIndex: z.number().int().min(0).max(31),
          textSha256: sha256
        })
      )
      .min(1)
      .max(32)
      .optional()
  })
  .refine(
    (input) => (input.nativeId === undefined && input.textReceipts === undefined) || input.outcome === 'confirmed'
  )
  .refine((input) => input.nativeId === undefined || input.textReceipts === undefined)

export type NativePhotoIngress = z.infer<typeof ingressBody>

export interface PhotoGatewayOptions {
  /** Credential-only check, before any request body is read. */
  authenticated(authorization: string | undefined): boolean
  /** Recheck the credential and the current route generation/profile together. */
  authorized(authorization: string | undefined, routeId: string, profile: string): boolean
  /** Maps native identities and persists the disposition (including a pass) before returning. */
  admit(request: NativePhotoIngress): Promise<'pass' | 'owned' | 'conflict'>
  /** A restored standalone parent may explicitly pass new events without re-granting an old photo generation. */
  passInactive?(request: NativePhotoIngress): Promise<boolean> | boolean
  /** Kick durable pending work without waiting for model completion. */
  resumeOwned(binding: PhotoBinding): void
  delivery: ReturnType<typeof createPhotoDelivery>
  storage: Storage
  /** Only the owner-legacy adapter reports ordinary native sends. */
  ordinaryReceipt?: { windowDays: number; now: () => Date }
}

const refusal = (status: number, code: string) => ({ status, body: { error: { code } } })
const MAX_PHOTO_BODY = 256 * 1024

/** JSON.parse silently keeps the last duplicate key. Refuse ambiguous wire evidence, including escaped keys. */
function checkUniqueKeys(raw: string): void {
  const objects: Set<string>[] = []
  for (const token of raw.matchAll(/("(?:[^"\\]|\\.)*")\s*(:)?|[{}]/gs)) {
    if (token[0] === '{') objects.push(new Set())
    else if (token[0] === '}') objects.pop()
    else if (token[2]) {
      const key = JSON.parse(token[1]!) as string
      const keys = objects.at(-1)
      if (!keys || keys.has(key)) throw new Error('duplicate photo body key')
      keys.add(key)
    }
  }
}

async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) throw new Error('photo body too large')
    chunks.push(chunk)
  }
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))
  const input: unknown = JSON.parse(raw)
  checkUniqueKeys(raw)
  return input
}

function parseRequest(action: PhotoAction, input: unknown) {
  switch (action) {
    case 'ingress':
      return { action, input: ingressBody.parse(input) }
    case 'resume':
      return { action, input: bindingBody.parse(input) }
    case 'claim':
      return { action, input: claimBody.parse(input) }
    case 'ordinary-text-receipt':
      return { action, input: ordinaryReceiptBody.parse(input) }
    case 'ack':
      return { action, input: ackBody.parse(input) }
  }
}

function boundEvent(storage: Storage, input: z.infer<typeof bindingBody>) {
  const row = storage.read((db) =>
    db
      .prepare(
        `SELECT p.chat_id AS chatId, p.sender_id AS senderId, p.disposition
       FROM web_photo_ingress p
       JOIN chat c ON c.chat_id = p.chat_id
       JOIN identity i ON i.subject_id = p.sender_id
       WHERE c.wa_id = ? AND c.type = ? AND (c.status = 'active' OR p.disposition = 'pass')
         AND i.wa_id = ? AND p.inbound_mid = ? AND p.route_id = ?`
      )
      .get(input.chat, input.kind, input.sender, input.mid, input.routeId)
  ) as { chatId: string; senderId: string; disposition: 'pass' | 'owned' } | undefined
  if (!row) return null
  const { disposition, ...ids } = row
  return { disposition, binding: { ...ids, mid: input.mid, routeId: input.routeId } }
}

export function createPhotoGateway(options: PhotoGatewayOptions) {
  async function handle(action: PhotoAction, request: IncomingMessage, ready: () => boolean, maxBody = MAX_PHOTO_BODY) {
    const authorization = request.headers.authorization
    if (!options.authenticated(authorization)) return refusal(401, 'gateway_auth_required')
    if (!ready()) return refusal(503, 'service_unavailable')
    let parsed: ReturnType<typeof parseRequest>
    try {
      parsed = parseRequest(action, await readJson(request, Math.min(maxBody, MAX_PHOTO_BODY)))
    } catch {
      return refusal(400, 'gateway_malformed')
    }
    if (!ready()) return refusal(503, 'service_unavailable')
    if (!options.authorized(authorization, parsed.input.routeId, parsed.input.profile)) {
      if (parsed.action === 'ingress' && (await options.passInactive?.(parsed.input)))
        return { status: 200, body: { schemaVersion: 3, disposition: 'pass', phase: 'final', deliveries: [] } }
      return refusal(409, 'photo_route_unavailable')
    }
    let admitted: 'pass' | 'owned' | undefined
    if (parsed.action === 'ingress') {
      // New and pending chats still need a durable pass for ordinary legacy provisioning.
      const chat = getChatByWaId(options.storage, parsed.input.chat)
      if (chat && chat.type !== parsed.input.kind) return refusal(409, 'photo_binding_unavailable')
      const result = await options.admit(parsed.input)
      if (result === 'conflict') return refusal(409, 'photo_binding_unavailable')
      if (!ready()) return refusal(503, 'service_unavailable')
      if (!options.authorized(authorization, parsed.input.routeId, parsed.input.profile))
        return refusal(409, 'photo_route_unavailable')
      admitted = result
    }
    const event = boundEvent(options.storage, parsed.input)
    if (!event || (admitted !== undefined && admitted !== event.disposition))
      return refusal(409, 'photo_binding_unavailable')
    if (parsed.action === 'ingress' || parsed.action === 'resume') {
      if (event.disposition === 'pass')
        return { status: 200, body: { schemaVersion: 3, disposition: 'pass', phase: 'final', deliveries: [] } }
      const manifest = options.delivery.resume(event.binding)
      if (!manifest) return refusal(409, 'photo_binding_unavailable')
      if (parsed.action === 'resume' && manifest.phase === 'pending') options.resumeOwned(event.binding)
      // A claimed image awaiting its ack is no longer dispatchable. The legacy worker expects
      // exactly one image in a prepared manifest, so expose a wait without kicking model work.
      const phase = manifest.phase === 'prepared' && manifest.deliveries.length === 0 ? 'pending' : manifest.phase
      return { status: 200, body: { schemaVersion: 3, disposition: 'owned', ...manifest, phase } }
    }
    if (parsed.action === 'ordinary-text-receipt') {
      const history = options.ordinaryReceipt
      if (!history) return refusal(409, 'photo_route_unavailable')
      if (event.disposition !== 'pass') return refusal(409, 'photo_binding_unavailable')
      const accepted = options.storage.tx((db) =>
        recordOrdinaryTextReceipt(db, event.binding, parsed.input, history.windowDays, history.now())
      )
      return accepted
        ? { status: 200, body: { schemaVersion: 3, accepted: true } }
        : refusal(409, 'receipt_unavailable')
    }
    if (event.disposition !== 'owned') return refusal(409, 'photo_binding_unavailable')
    const claim = { ...event.binding, id: parsed.input.id }
    if (parsed.action === 'claim') {
      const delivery = options.delivery.claim(claim)
      return delivery ? { status: 200, body: { schemaVersion: 3, delivery } } : refusal(409, 'delivery_unavailable')
    }
    const accepted = options.delivery.ack({
      ...claim,
      outcome: parsed.input.outcome,
      nativeId: parsed.input.nativeId,
      textReceipts: parsed.input.textReceipts
    })
    return accepted ? { status: 200, body: { schemaVersion: 3, accepted: true } } : refusal(409, 'delivery_unavailable')
  }
  return { handle }
}

export type PhotoGateway = ReturnType<typeof createPhotoGateway>
