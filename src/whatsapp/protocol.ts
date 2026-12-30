import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { accessSchema } from '../access/wire.js'

// The link protocol shared by the core and the runtime (docs/trd/whatsapp-runtime.md#link-protocol).

export const LINK_SYNC_PATH = '/v3/aira/link/sync'
export const LINK_EVENT_PATH = '/v3/aira/link/event'
export const LINK_TOKEN_FILE = 'whatsapp-link.token'
/** The core counts a runtime as gone, and admits another, after this long without contact. */
export const LINK_LOSS_MS = 10_000
/**
 * Without a valid answer for this long, the runtime stops the bridge. The core shows no code of a pairing bridge that
 * it has not heard of for as long.
 */
export const STOP_AFTER_MS = 5000
export const CODE_MAX_TTL_MS = 60_000
/** The refusals that judge an event for good. Anything else leaves it to be sent again. */
export const FINAL_REFUSALS: ReadonlySet<string> = new Set([
  'invalid_body',
  'stale_event',
  'bundle_mismatch',
  'whatsapp_unavailable',
  'gateway_auth_required',
  'gateway_malformed'
])

export const reasonSchema = z.enum([
  'interrupted',
  'timeout',
  'owner_cancelled',
  'wrong_account',
  'logged_out',
  'passkey_required',
  'runtime_lost',
  'bundle_mismatch',
  'session_missing',
  'bridge_exited'
])
export type LinkReason = z.infer<typeof reasonSchema>

const phase = z.enum(['idle', 'pairing', 'paired', 'running', 'stopping'])
export type RuntimePhase = z.infer<typeof phase>

const generation = z.number().int().nonnegative()
export const accountSchema = z.string().regex(/^[0-9]{5,20}$/)
export const bundleIdSchema = z.string().regex(/^[0-9a-f]{64}$/)

/** A device identity as the pinned library's `jidEncode` writes it: `<number>[_agent][:device]@<server>`. */
const IDENTITY = /^([0-9]{5,20})(?:_[0-9]+)?(?::[0-9]+)?@(s\.whatsapp\.net|lid|hosted|hosted\.lid)$/

/** The number and server of an identity, or nothing. The number is a phone number only at `s.whatsapp.net`. */
export function parseIdentity(id: string): { number: string; server: string } | undefined {
  const [, number, server] = IDENTITY.exec(id) ?? []
  return number && server ? { number, server } : undefined
}

export const syncSchema = z.strictObject({
  schemaVersion: z.literal(3),
  runtimeId: z.uuid(),
  /** Higher with each synchronization of this runtime, so that a late one is known as such. */
  seq: z.number().int().positive(),
  bundleId: bundleIdSchema,
  buildSha: z.string().min(1).max(64),
  phase,
  /**
   * The attempt that created the stored session, or null without usable credentials. `unknown`: it could not be read,
   * which proves nothing.
   */
  session: z.union([z.uuid(), z.literal('unknown')]).nullable(),
  /**
   * An account that a bridge in `run` has shown, with the attempt and generation of that bridge. It is judged against
   * that binding only, and proves nothing about a bridge that runs now.
   */
  account: z.strictObject({ id: accountSchema, attemptId: z.uuid(), generation }).nullable(),
  /** True only while that bridge is connected now. */
  connected: z.boolean(),
  attemptId: z.uuid().nullable(),
  generation: generation.nullable(),
  /** What the runtime can enforce. Without exactly `admission` it never gets `run`. */
  capabilities: z.array(z.string().max(32)).max(8).optional()
})

export const answerSchema = z
  .strictObject({
    desired: z.enum(['idle', 'pair', 'run', 'unlink']),
    attemptId: z.uuid().nullable(),
    generation,
    /** Only with `run`. Without it the runtime holds no grant. */
    access: accessSchema.optional()
  })
  // An instruction that starts a bridge names what it is for. One that does not is no answer at all.
  .refine(
    ({ desired, attemptId, generation }) =>
      (desired !== 'pair' && desired !== 'run') || (attemptId !== null && generation > 0)
  )
export type LinkAnswer = z.infer<typeof answerSchema>

const event = { schemaVersion: z.literal(3), runtimeId: z.uuid(), attemptId: z.uuid().nullable(), generation }
// A QR symbol has 21 to 177 modules a side, in steps of four.
const size = z
  .number()
  .int()
  .min(21)
  .max(177)
  .refine((value) => (value - 17) % 4 === 0)

export const eventSchema = z.discriminatedUnion('type', [
  z
    .strictObject({
      ...event,
      type: z.literal('code'),
      /** Rises with each code of an attempt, so that an earlier one is known as such. */
      ordinal: z.number().int().positive(),
      size,
      modules: z
        .string()
        .max(177 * 177)
        .regex(/^[01]+$/),
      // What remains of the code when the event is sent.
      expiresInMs: z.number().int().min(1).max(CODE_MAX_TTL_MS)
    })
    .refine((value) => value.modules.length === value.size * value.size),
  z.strictObject({ ...event, type: z.literal('linked'), account: accountSchema }),
  // A contradiction comes only from a synchronization, which also ends the grants.
  z.strictObject({
    ...event,
    type: z.literal('failed'),
    reason: reasonSchema.exclude(['wrong_account', 'session_missing'])
  }),
  z.strictObject({ ...event, type: z.literal('unlinked') })
])
export type LinkEvent = z.infer<typeof eventSchema>

const registrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  source: z.string(),
  files: z
    .array(z.strictObject({ path: z.string().regex(/^[A-Za-z0-9_-]+\.(js|json)$/), sha256: bundleIdSchema }))
    .refine((files) => new Set(files.map((file) => file.path)).size === files.length)
})

export interface BundleRegistry {
  id: string
  files: Readonly<Record<string, string>>
}

/** The reviewed registry. `id` is the SHA-256 of the file's exact bytes, as the host CLI computes it. */
export function loadBundleRegistry(): BundleRegistry {
  const raw = readFileSync(new URL('../whatsapp-runtime/bundle.json', import.meta.url))
  const { files } = registrySchema.parse(JSON.parse(raw.toString('utf8')))
  return {
    id: createHash('sha256').update(raw).digest('hex'),
    files: Object.fromEntries(files.map((file) => [file.path, file.sha256]))
  }
}
