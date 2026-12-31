import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { readPrivateText, writePrivateText } from '../config/private-store.js'
import { ensurePrivateToken, verifyStandaloneOwnerToken } from '../config/standalone-owner.js'
import { getChat, getChatByWaId } from '../settings/chats.js'
import { resolveSetting } from '../settings/settings.js'
import type { Storage } from '../storage/database.js'
import type { TurnReply } from '../turn/pipeline.js'
import {
  PORTABLE_REMINDER_PREFIX,
  type ReminderOccurrence,
  type ReminderScope,
  reminderChatEnabled,
  sameReminderScope
} from './reminder-scope.js'
import type { GatewayRequest } from './request.js'
import { createStandaloneDeliveryLedger } from './standalone-delivery.js'
import { decodeDirectMedia, directMediaSchema } from './standalone-media.js'
import { createStandaloneReminderQueue } from './standalone-reminders.js'
import { recoverPhotoCheckpoints } from './web-photo-delivery.js'

export const STANDALONE_ADAPTER_VERSION = 'hermes-v0.23.4'
export const STANDALONE_ADAPTER_VERSIONS = ['hermes-v0.23.2', 'hermes-v0.23.3', STANDALONE_ADAPTER_VERSION] as const
const adapterVersionSchema = z.enum(STANDALONE_ADAPTER_VERSIONS)
const profileId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9@._:+-]+$/)
const receiptSchema = z.strictObject({
  schemaVersion: z.literal(1),
  state: z.literal('connected'),
  adapterVersion: z.string().min(1).max(80),
  profile: profileId,
  verifiedAt: z.iso.datetime()
})
const disconnectReceipt = z.strictObject({ schemaVersion: z.literal(1), state: z.literal('disconnected') })
const attachment = z.strictObject({
  schemaVersion: z.literal(1),
  adapterVersion: adapterVersionSchema,
  profile: profileId,
  action: z.enum(['connect', 'disconnect'])
})
const turnSchema = z.strictObject({
  schemaVersion: z.literal(1),
  profile: profileId,
  platform: z.literal('whatsapp'),
  kind: z.enum(['dm', 'group']),
  chat: identifier,
  sender: identifier,
  mid: identifier.refine((mid) => !mid.startsWith(PORTABLE_REMINDER_PREFIX)),
  text: z.string().trim().min(1).max(32_768)
})
const directMediaItems = [
  z.literal('text'),
  z.literal('document'),
  z.literal('receive-image'),
  z.literal('receive-audio'),
  z.literal('receive-video'),
  z.literal('receive-pdf')
] as const
const directMediaCapabilities = z.tuple(directMediaItems)
const schedulerCapabilities = z.tuple([...directMediaItems, z.literal('scheduler')])
const typedCapabilities = z.union([
  z.tuple([z.literal('text')]),
  z.tuple([z.literal('text'), z.literal('document')]),
  directMediaCapabilities,
  schedulerCapabilities
])
type TypedCapabilities = z.infer<typeof typedCapabilities>
const typedReceipt = receiptSchema.extend({
  schemaVersion: z.literal(2),
  routeId: z.uuid(),
  capabilities: typedCapabilities
})
const connectedReceipt = z.union([receiptSchema, typedReceipt])
const deadlineMs = z.number().int().safe()
const typedAttachment = z.discriminatedUnion('action', [
  attachment.extend({
    schemaVersion: z.literal(2),
    action: z.literal('connect'),
    capabilities: typedCapabilities,
    deadlineMs
  }),
  attachment.extend({ schemaVersion: z.literal(2), action: z.literal('disconnect'), routeId: z.uuid(), deadlineMs }),
  attachment.extend({ schemaVersion: z.literal(2), action: z.literal('downgrade'), routeId: z.uuid(), deadlineMs })
])
// Photo negotiation is deliberately separate from the older exact v1/v2 receipts and envelopes.
const photoMimes = z.tuple([z.literal('image/jpeg'), z.literal('image/png')])
const helperHash = z.string().regex(/^[0-9a-f]{64}$/)
const photoAttachmentBase = z.strictObject({
  schemaVersion: z.literal(3),
  adapterVersion: adapterVersionSchema,
  profile: profileId,
  parentRouteId: z.uuid(),
  helperSha256: helperHash,
  deadlineMs
})
const photoAttachment = z.discriminatedUnion('action', [
  photoAttachmentBase.extend({ action: z.literal('connect'), mimes: photoMimes }),
  photoAttachmentBase.extend({ action: z.literal('disconnect'), routeId: z.uuid() })
])
const photoReceipt = photoAttachmentBase.omit({ deadlineMs: true }).extend({
  routeId: z.uuid({ version: 'v4' }),
  notBeforeMs: z.number().int().positive(),
  mimes: photoMimes
})
const photoActivation = z.strictObject({ routeId: z.uuid({ version: 'v4' }), notBeforeMs: z.number().int().positive() })
export type PhotoRouteStatus = {
  routeId: string
  profile: string
  mimes: readonly ['image/jpeg', 'image/png']
}
/** Trusted local release evidence, never inferred from a client capability declaration. */
export type VerifiedStandalonePhotoHelper = {
  adapterVersion: (typeof STANDALONE_ADAPTER_VERSIONS)[number]
  helperSha256: string
}
const typedTurn = turnSchema.extend({ schemaVersion: z.literal(2), routeId: z.uuid() })
const mediaTurn = typedTurn.extend({ media: directMediaSchema })
const deliveryBinding = z.strictObject({
  schemaVersion: z.literal(2),
  routeId: z.uuid(),
  profile: profileId,
  chat: identifier,
  mid: identifier,
  id: z.uuid()
})
const deliveryAck = deliveryBinding.extend({ outcome: z.enum(['confirmed', 'failed', 'unknown']) })
const schedulerScope = z.strictObject({ schemaVersion: z.literal(2), routeId: z.uuid(), profile: profileId })
const schedulerClaim = schedulerScope.extend({ id: z.uuid() })
const schedulerAck = schedulerClaim.extend({ outcome: z.enum(['confirmed', 'failed', 'unknown']) })
// The agents capability has its own receipt, bound to one typed parent (docs/trd/agents.md#standalone-transport).
const agentsAttachmentBase = z.strictObject({
  schemaVersion: z.literal(1),
  adapterVersion: adapterVersionSchema,
  profile: profileId,
  parentRouteId: z.uuid(),
  helperSha256: helperHash,
  deadlineMs
})
const agentsAttachment = z.discriminatedUnion('action', [
  agentsAttachmentBase.extend({ action: z.literal('connect') }),
  agentsAttachmentBase.extend({ action: z.literal('disconnect'), routeId: z.uuid() })
])
const agentsActivation = z.strictObject({ routeId: z.uuid({ version: 'v4' }) })
/** `receiptDue`: a disconnect ended this route and still has its receipt to write. */
const agentsRevoked = z.strictObject({ state: z.literal('revoked'), receiptDue: z.uuid().optional() })
const agentsReceipt = agentsAttachmentBase.omit({ deadlineMs: true }).extend({ routeId: z.uuid({ version: 'v4' }) })
/** A disk that cannot be read proves nothing about a route, unlike a file that is gone or wrong. */
const UNREADABLE = Symbol('unreadable')
function ioFault(error: unknown): boolean {
  const code = ((error as Error).cause ?? (error as NodeJS.ErrnoException)) as NodeJS.ErrnoException
  return typeof code.code === 'string' && code.code !== 'ELOOP' && code.code !== 'ENOTDIR'
}
/** Undefined is a private file that is absent or wrong. */
function readState(path: string): unknown {
  try {
    const raw = readPrivateText(path, 4096)
    return raw === undefined ? undefined : JSON.parse(raw)
  } catch (error) {
    return ioFault(error) ? UNREADABLE : undefined
  }
}

/** The helper polls about once a second. One send may hold a poll back for the bridge's 30 seconds. */
export const AGENTS_LEASE_MS = 30_000
export type AgentsRouteStatus = { routeId: string; profile: string }
type StructuredTurn = Pick<z.infer<typeof turnSchema>, 'platform' | 'kind' | 'chat' | 'sender' | 'mid' | 'text'>
type InactiveRoute = {
  state: 'disconnected' | 'invalid' | 'unsupported'
  adapterVersion: null
  profile: null
  verifiedAt: null
  protocolVersion?: never
  routeId?: never
  capabilities?: never
}
type ConnectedRoute = {
  state: 'connected'
  adapterVersion: (typeof STANDALONE_ADAPTER_VERSIONS)[number]
  profile: string
  verifiedAt: string
}
type V1Route = ConnectedRoute & { protocolVersion?: never; routeId?: never; capabilities?: never }
type V2Route = ConnectedRoute & { protocolVersion: 2; routeId: string; capabilities: TypedCapabilities }
export type HermesRouteStatus = InactiveRoute | V1Route | V2Route

export const hasDocumentCapability = (route: HermesRouteStatus | undefined): boolean =>
  route?.state === 'connected' &&
  route.protocolVersion === 2 &&
  route.capabilities.some((capability) => capability === 'document')

export const hasMediaCapability = (route: HermesRouteStatus | undefined): boolean =>
  route?.state === 'connected' &&
  route.protocolVersion === 2 &&
  route.capabilities.some((capability) => capability === 'receive-image')

export const hasSchedulerCapability = (route: HermesRouteStatus | undefined): boolean =>
  route?.state === 'connected' &&
  route.protocolVersion === 2 &&
  route.capabilities.some((capability) => capability === 'scheduler')

/** A structured turn of any standalone route as the pipeline takes it. */
export const asTurn = ({
  platform,
  kind,
  chat,
  sender,
  mid,
  text
}: StructuredTurn): Extract<GatewayRequest, { type: 'turn' }> => ({
  type: 'turn',
  marker: { platform, kind, chat, sender, mid },
  text,
  earlier: '',
  attachments: [],
  stream: false,
  includeUsage: false
})

export class StandaloneGatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(code)
  }
}

const detached: InactiveRoute = { state: 'disconnected', adapterVersion: null, profile: null, verifiedAt: null }

export function createStandaloneGateway(
  dataRoot: string,
  storage: Storage,
  now: () => Date = () => new Date(),
  verifiedPhotoHelpers: readonly VerifiedStandalonePhotoHelper[] = [],
  verifiedAgentsHelpers: readonly string[] = []
) {
  const token = ensurePrivateToken(dataRoot, 'gateway.token')
  const receiptPath = join(dataRoot, 'standalone', 'hermes.json')
  const photoReceiptPath = join(dataRoot, 'standalone', 'hermes-photo.json')
  // Not included in portable backups: a copied database cannot activate an old native route.
  const photoActivationPath = join(dataRoot, 'web-photo-activation.json')

  const agentsReceiptPath = join(dataRoot, 'standalone', 'hermes-agents.json')
  // Outside the backed-up trees, so a restored backup, which holds the database row, stays dormant.
  const agentsActivationPath = join(dataRoot, 'hermes-agents-activation.json')
  let agentsHooks = { changed: () => {}, revoked: () => {} }
  let agentsSeen: { routeId: string; at: number } | undefined
  let agentsLapse: NodeJS.Timeout | undefined

  const parentStatus = (value: unknown): HermesRouteStatus => {
    if (disconnectReceipt.safeParse(value).success) return { ...detached }
    const parsed = connectedReceipt.safeParse(value)
    if (!parsed.success) return { ...detached, state: 'invalid' }
    const adapterVersion = adapterVersionSchema.safeParse(parsed.data.adapterVersion)
    if (!adapterVersion.success) return { ...detached, state: 'unsupported' }
    const route: ConnectedRoute = {
      state: 'connected',
      adapterVersion: adapterVersion.data,
      profile: parsed.data.profile,
      verifiedAt: parsed.data.verifiedAt
    }
    return parsed.data.schemaVersion === 2
      ? { ...route, protocolVersion: 2, routeId: parsed.data.routeId, capabilities: parsed.data.capabilities }
      : route
  }

  const status = (): HermesRouteStatus => {
    try {
      const raw = readPrivateText(receiptPath, 4096)
      return raw === undefined ? { ...detached } : parentStatus(JSON.parse(raw))
    } catch {
      return { ...detached, state: 'invalid' }
    }
  }

  const authorized = (header: string | undefined): boolean => {
    const candidate = header?.match(/^Bearer ([0-9a-f]{64})$/)?.[1]
    return candidate !== undefined && verifyStandaloneOwnerToken(token, candidate)
  }

  const approvedHelper = (version: string, hash: string): boolean =>
    verifiedPhotoHelpers.some((helper) => helper.adapterVersion === version && helper.helperSha256 === hash)

  const boundPhotoReceipt = (parent: HermesRouteStatus) => {
    if (parent.state !== 'connected' || parent.protocolVersion !== 2) return null
    try {
      const raw = readPrivateText(photoReceiptPath, 4096)
      if (raw === undefined) return null
      const parsed = photoReceipt.safeParse(JSON.parse(raw))
      if (!parsed.success) return null
      const receipt = parsed.data
      return receipt.parentRouteId === parent.routeId &&
        receipt.routeId !== parent.routeId &&
        receipt.profile === parent.profile &&
        receipt.adapterVersion === parent.adapterVersion
        ? receipt
        : null
    } catch {
      return null
    }
  }

  const activePhotoStatus = (parent: HermesRouteStatus): PhotoRouteStatus | null => {
    const receipt = boundPhotoReceipt(parent)
    if (!receipt || !approvedHelper(receipt.adapterVersion, receipt.helperSha256)) return null
    try {
      const raw = readPrivateText(photoActivationPath, 4096)
      const activation = raw ? photoActivation.safeParse(JSON.parse(raw)) : undefined
      if (
        !activation?.success ||
        activation.data.routeId !== receipt.routeId ||
        activation.data.notBeforeMs !== receipt.notBeforeMs
      )
        return null
    } catch {
      return null
    }
    const { routeId, profile, mimes } = receipt
    return { routeId, profile, mimes }
  }

  const photoStatus = (): PhotoRouteStatus | null => activePhotoStatus(status())
  const photoCutoff = (routeId: string): number | undefined => {
    const parent = status()
    const receipt = boundPhotoReceipt(parent)
    return activePhotoStatus(parent)?.routeId === routeId ? receipt?.notBeforeMs : undefined
  }
  const retirePhotoRoute = (routeId: string) => {
    // First, so that a restored receipt can never revive this route.
    writePrivateText(photoActivationPath, JSON.stringify({ state: 'revoked' }) + '\n', true)
    // Retire the old generation's prepared/uncertain checkpoints before changing the route authority.
    recoverPhotoCheckpoints(storage, now, routeId)
    storage.tx((db) =>
      db
        .prepare("UPDATE standalone_delivery SET expires_at=min(expires_at,?) WHERE route_id=? AND state='pending'")
        .run(now().toISOString(), routeId)
    )
    writePrivateText(photoReceiptPath, JSON.stringify({ schemaVersion: 3, state: 'disconnected' }) + '\n', true)
  }

  const authorizedPhotoRoute = (header: string | undefined, routeId: string, profile: string): boolean => {
    if (!authorized(header)) return false
    const route = photoStatus()
    return route !== null && route.routeId === routeId && route.profile === profile
  }

  const attachPhoto = (input: unknown): PhotoRouteStatus | null => {
    const parsed = photoAttachment.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'hermes_contract_failed')
    const data = parsed.data
    const remaining = data.deadlineMs - now().getTime()
    if (remaining <= 0 || remaining > 10_000) throw new StandaloneGatewayError(409, 'hermes_contract_failed')
    const parent = status()
    if (parent.state === 'connected' && parent.profile !== data.profile)
      throw new StandaloneGatewayError(409, 'hermes_profile_conflict')
    if (
      parent.state !== 'connected' ||
      parent.protocolVersion !== 2 ||
      parent.routeId !== data.parentRouteId ||
      parent.adapterVersion !== data.adapterVersion
    )
      throw new StandaloneGatewayError(409, 'hermes_contract_failed')
    let receipt: z.infer<typeof photoReceipt>
    if (data.action === 'connect') {
      if (!approvedHelper(data.adapterVersion, data.helperSha256))
        throw new StandaloneGatewayError(409, 'hermes_contract_failed')
      const current = boundPhotoReceipt(parent)
      if (current) {
        if (current.helperSha256 === data.helperSha256 && activePhotoStatus(parent)) return photoStatus()
        // A valid old receipt without its lineage marker is dormant (e.g. restore).
        // The explicit connect rotates it and fences all pre-activation native timestamps.
        if (activePhotoStatus(parent)) throw new StandaloneGatewayError(409, 'hermes_contract_failed')
        retirePhotoRoute(current.routeId)
      }
      const { action: _action, deadlineMs: _deadline, ...capability } = data
      receipt = { ...capability, routeId: randomUUID(), notBeforeMs: Math.ceil(now().getTime() / 1000) * 1000 }
    } else {
      const current = boundPhotoReceipt(parent)
      if (current?.routeId !== data.routeId || current.helperSha256 !== data.helperSha256)
        throw new StandaloneGatewayError(409, 'hermes_contract_failed')
      retirePhotoRoute(current.routeId)
      return null
    }
    try {
      writePrivateText(photoReceiptPath, JSON.stringify(receipt) + '\n', true)
      writePrivateText(
        photoActivationPath,
        JSON.stringify({ routeId: receipt.routeId, notBeforeMs: receipt.notBeforeMs }) + '\n',
        true
      )
    } catch {
      throw new StandaloneGatewayError(503, 'hermes_contract_failed')
    }
    const result = photoStatus()
    if (data.action === 'connect' ? result === null : result !== null)
      throw new StandaloneGatewayError(503, 'hermes_contract_failed')
    return result
  }

  const mayDeliverOnPhotoRoute = (
    routeId: string | undefined,
    chatId: string,
    feature: 'features.photos' | 'features.reports'
  ): boolean => {
    const parent = status()
    if (!routeId || activePhotoStatus(parent)?.routeId !== routeId) return false
    // A separate image capability cannot implicitly add document authority to a text-only v2 parent.
    if (feature === 'features.reports' && !hasDocumentCapability(parent)) return false
    const chat = getChat(storage, chatId)
    return chat?.status === 'active' && resolveSetting(storage, chat, feature).value === true
  }

  const canDeliverPhoto = (routeId: string | undefined, chatId: string): boolean =>
    mayDeliverOnPhotoRoute(routeId, chatId, 'features.photos')

  const canDeliverPhotoReport = (routeId: string | undefined, chatId: string): boolean =>
    mayDeliverOnPhotoRoute(routeId, chatId, 'features.reports')

  const canDeliverDocument = (routeId: string | undefined, chatId: string): boolean => {
    const route = status()
    if (
      !routeId ||
      route.state !== 'connected' ||
      route.protocolVersion !== 2 ||
      route.routeId !== routeId ||
      !hasDocumentCapability(route)
    )
      return false
    const chat = getChat(storage, chatId)
    return chat?.status === 'active' && resolveSetting(storage, chat, 'features.reports').value === true
  }

  const canReceiveMedia = (routeId: string | undefined, chatId: string): boolean => {
    const route = status()
    if (!routeId || route.routeId !== routeId || !hasMediaCapability(route)) return false
    const chat = getChat(storage, chatId)
    return (
      chat?.status === 'active' &&
      resolveSetting(storage, chat, 'features.media').value === true &&
      resolveSetting(storage, chat, 'muted').value === false
    )
  }

  const currentReminderScope = (): ReminderScope | null => {
    const route = status()
    return route.state === 'connected' && route.protocolVersion === 2 && hasSchedulerCapability(route)
      ? { routeId: route.routeId, profile: route.profile }
      : null
  }

  const reminderScopeFor = (routeId: string | undefined, chatId: string): ReminderScope | null => {
    const scope = currentReminderScope()
    return scope && scope.routeId === routeId && reminderChatEnabled(storage, chatId) ? scope : null
  }

  const mayRunReminder = (scope: ReminderScope, chatId: string): boolean =>
    sameReminderScope(reminderScopeFor(scope.routeId, chatId), scope)

  const boundAgentsReceipt = (parent: HermesRouteStatus, value: unknown) => {
    if (parent.state !== 'connected' || parent.protocolVersion !== 2) return null
    const receipt = agentsReceipt.safeParse(value).data
    return receipt &&
      receipt.parentRouteId === parent.routeId &&
      receipt.profile === parent.profile &&
      receipt.adapterVersion === parent.adapterVersion
      ? receipt
      : null
  }

  const activatedAgentsRoute = (): string | undefined =>
    agentsActivation.safeParse(readState(agentsActivationPath)).data?.routeId
  /** Only `connect` writes this row, so a file that comes back cannot bring its route back. */
  const currentAgentsRoute = () =>
    storage.read((db) => db.prepare<[], string>('SELECT route_id FROM agent_route').pluck().get())

  /** Routes seen to disagree. Kept in memory too, in case the revocation itself cannot be written. */
  const condemned = new Set<string>()

  type AgentsReading = {
    route: AgentsRouteStatus | null
    parent: HermesRouteStatus
    receipt: z.infer<typeof agentsReceipt> | null
    activated: string | null
  }

  /**
   * The one reader of the route state: the gateway door, the status, a poll, the sweep and the attach calls all come
   * here, and each file is opened once. When the row or the activation names a route and the row, the activation and
   * the receipts no longer agree, the route is revoked before this returns. A file that cannot be read only refuses.
   */
  const readAgents = (): AgentsReading | typeof UNREADABLE => {
    let row: string | undefined
    try {
      row = currentAgentsRoute()
    } catch {
      return UNREADABLE
    }
    const activation = readState(agentsActivationPath)
    const stored = readState(agentsReceiptPath)
    const typed = readState(receiptPath)
    const unreadable = [activation, stored, typed].includes(UNREADABLE)
    const parent = parentStatus(typed)
    const receipt = boundAgentsReceipt(parent, stored)
    const activated = agentsActivation.safeParse(activation).data?.routeId
    const seen = { parent, receipt, activated: activated ?? null }
    if (row === undefined && activated === undefined) return unreadable ? UNREADABLE : { route: null, ...seen }
    if (
      !unreadable &&
      receipt &&
      receipt.adapterVersion === STANDALONE_ADAPTER_VERSION &&
      verifiedAgentsHelpers.includes(receipt.helperSha256) &&
      receipt.routeId === row &&
      receipt.routeId === activated &&
      !condemned.has(receipt.routeId)
    )
      return { route: { routeId: receipt.routeId, profile: receipt.profile }, ...seen }
    // A file that could not be read proves nothing. What the readable ones contradict is final all the same.
    if (unreadable && (activation === UNREADABLE || (row !== undefined && row === activated))) return UNREADABLE
    for (const routeId of [row, activated]) if (routeId) condemned.add(routeId)
    try {
      endAgents(false, activated ?? null)
    } catch {
      // The route stays condemned, and the cleanup is retried.
    }
    return unreadable ? UNREADABLE : { route: null, ...seen }
  }

  const readAgentsRoute = (): AgentsRouteStatus | null | typeof UNREADABLE => {
    const reading = readAgents()
    return reading === UNREADABLE ? UNREADABLE : reading.route
  }

  /** For an attach call: what it sees is revoked first, and a route that cannot be read changes nothing. */
  const reconcileAgents = (): AgentsReading => {
    const reading = readAgents()
    if (reading === UNREADABLE) throw new StandaloneGatewayError(503, 'hermes_contract_failed')
    return reading
  }

  /** The negotiated route, read from disk on every call, so a revoked route stops at once. */
  const agentsStatus = (): AgentsRouteStatus | null => {
    const route = readAgentsRoute()
    return route === UNREADABLE ? null : route
  }

  const leased = (routeId: string): boolean => {
    if (agentsSeen?.routeId !== routeId) return false
    const age = now().getTime() - agentsSeen.at
    return age >= 0 && age < AGENTS_LEASE_MS
  }

  /** The route authorizes new work only while its helper proves it is alive. */
  const agentsHeld = (): boolean => {
    const route = agentsStatus()
    return route !== null && leased(route.routeId)
  }

  /** A timer can fire early by the clock, so it waits again for what is left. */
  const endLeaseIn = (ms: number): void => {
    agentsLapse = setTimeout(() => {
      const left = agentsSeen!.at + AGENTS_LEASE_MS - now().getTime()
      if (left > 0 && left <= AGENTS_LEASE_MS) endLeaseIn(left)
      else agentsHooks.changed()
    }, ms)
    agentsLapse.unref()
  }

  /** Call only for a poll that passed `authorizedAgentsRoute`. */
  const agentsPolled = (routeId: string): void => {
    if (agentsStatus()?.routeId !== routeId) return
    const held = leased(routeId)
    // After a lapse, first end all that waited, as the timer does. By the clock, whether or not it has fired.
    if (!held && agentsSeen) agentsHooks.changed()
    agentsSeen = { routeId, at: now().getTime() }
    clearTimeout(agentsLapse)
    endLeaseIn(AGENTS_LEASE_MS)
    if (!held) agentsHooks.changed()
  }

  /**
   * The door of the six agent routes. Only `refused` is final for the adapter. `waiting` is a lapsed lease or a
   * disk fault, which the next poll or read can end. `live` asks for the lease as well.
   */
  const agentsDoor = (
    header: string | undefined,
    routeId: string | undefined,
    live: boolean
  ): 'open' | 'refused' | 'waiting' => {
    if (!authorized(header) || routeId === undefined) return 'refused'
    const route = readAgentsRoute()
    if (route === UNREADABLE) return 'waiting'
    if (route?.routeId !== routeId) return 'refused'
    return !live || leased(routeId) ? 'open' : 'waiting'
  }

  const writeAgents = (path: string, value: unknown) => {
    try {
      writePrivateText(path, JSON.stringify(value) + '\n', true)
    } catch {
      throw new StandaloneGatewayError(503, 'hermes_contract_failed')
    }
  }

  /** Owed once a route's row is gone, until its work is cancelled. */
  let cleanupDue = false
  /**
   * Ends the current route for good: the database first, then the activation. The caller changes a receipt only
   * after this returns, so a stop at any step leaves nothing authorized.
   */
  const revokeAgents = (activated: string | null | undefined = activatedAgentsRoute()): boolean => {
    const ended = storage.tx((db) => db.prepare('DELETE FROM agent_route').run().changes > 0)
    const active = activated != null
    // The row is gone, so no new route can exist before the cleanup is done: from here on it is owed.
    if (ended || active) cleanupDue = true
    if (active) writeAgents(agentsActivationPath, { state: 'revoked' })
    return ended || active
  }

  let ending = false
  /**
   * Revokes, then cancels the route's work when something ended or `always`. The waits and the listener are told in
   * every case, also when a write fails part way. What was left unfinished is retried by the sweep.
   */
  const endAgents = (always: boolean, activated?: string | null): void => {
    if (ending) return
    ending = true
    let ended = true
    try {
      ended = revokeAgents(activated) || always || cleanupDue
      if (ended) agentsHooks.revoked()
      cleanupDue = false
    } finally {
      try {
        if (ended) agentsHooks.changed()
      } finally {
        ending = false
      }
    }
  }

  /** The route of a disconnect that could not write its receipt. Also noted in the activation, for a restart. */
  let receiptDue: string | undefined
  const writeDisconnected = () => {
    writeAgents(agentsReceiptPath, { schemaVersion: 1, state: 'disconnected' })
    receiptDue = undefined
  }

  /** The sweep: finish an unfinished cleanup and receipt, then look at the route. */
  const healAgents = (): void => {
    if (cleanupDue)
      try {
        endAgents(false)
      } catch {
        // Still due.
      }
    // Not while cleanup is owed: a retried disconnect needs the receipt to finish it.
    if (receiptDue && !cleanupDue) {
      const stored = readState(agentsReceiptPath)
      // A later connect has written its own receipt, which stays.
      if (stored !== UNREADABLE && agentsReceipt.safeParse(stored).data?.routeId !== receiptDue) receiptDue = undefined
      else if (stored !== UNREADABLE)
        try {
          writeDisconnected()
        } catch {
          // Still due.
        }
    }
    agentsStatus()
  }

  const attachAgents = (input: unknown): AgentsRouteStatus | null => {
    const parsed = agentsAttachment.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'hermes_contract_failed')
    const data = parsed.data
    const { route: active, parent, receipt: current, activated } = reconcileAgents()
    const remaining = data.deadlineMs - now().getTime()
    if (remaining <= 0 || remaining > 10_000) throw new StandaloneGatewayError(409, 'hermes_contract_failed')
    if (parent.state === 'connected' && parent.profile !== data.profile)
      throw new StandaloneGatewayError(409, 'hermes_profile_conflict')
    if (
      data.adapterVersion !== STANDALONE_ADAPTER_VERSION ||
      (parent.state === 'connected' && parent.protocolVersion !== 2)
    )
      throw new StandaloneGatewayError(409, 'agents_transport_unsupported')
    if (
      parent.state !== 'connected' ||
      parent.protocolVersion !== 2 ||
      parent.routeId !== data.parentRouteId ||
      parent.adapterVersion !== data.adapterVersion
    )
      throw new StandaloneGatewayError(409, 'hermes_contract_failed')
    if (data.action === 'disconnect') {
      if (current?.routeId !== data.routeId || current.helperSha256 !== data.helperSha256)
        throw new StandaloneGatewayError(409, 'hermes_contract_failed')
      try {
        endAgents(true, activated)
        writeDisconnected()
      } catch (error) {
        // With the row gone the route has ended, so the sweep may finish its receipt.
        if (currentAgentsRoute() === undefined) {
          receiptDue = current.routeId
          try {
            writeAgents(agentsActivationPath, { state: 'revoked', receiptDue })
          } catch {
            // Remembered until the core stops. The adapter's retry or the next connect writes it then.
          }
        }
        throw error
      }
      return null
    }
    if (!verifiedAgentsHelpers.includes(data.helperSha256))
      throw new StandaloneGatewayError(409, 'hermes_contract_failed')
    if (active) {
      if (current?.helperSha256 !== data.helperSha256) throw new StandaloneGatewayError(409, 'hermes_contract_failed')
      return active
    }
    const { action: _action, deadlineMs: _deadline, ...capability } = data
    const routeId = randomUUID()
    // A new route starts with no work from an earlier one.
    endAgents(true, activated)
    writeAgents(agentsReceiptPath, { ...capability, routeId })
    writeAgents(agentsActivationPath, { routeId })
    storage.tx((db) => db.prepare('INSERT INTO agent_route VALUES (1,?)').run(routeId))
    agentsHooks.changed()
    const result = agentsStatus()
    if (!result) throw new StandaloneGatewayError(503, 'hermes_contract_failed')
    return result
  }

  const delivery = createStandaloneDeliveryLedger(storage, {
    now,
    filesDir: join(dataRoot, 'files'),
    mayDeliverDocument: canDeliverDocument,
    currentRoute: () => {
      const route = status()
      return route.state === 'connected' && route.protocolVersion === 2 ? (route.routeId ?? null) : null
    }
  })
  const reminders = createStandaloneReminderQueue(storage, delivery, currentReminderScope, now)

  const persist = (receipt: unknown): HermesRouteStatus => {
    // A change of the typed parent ends the agents capability, before the parent receipt changes.
    endAgents(false)
    try {
      writePrivateText(receiptPath, JSON.stringify(receipt) + '\n', true)
    } catch {
      throw new StandaloneGatewayError(503, 'hermes_contract_failed')
    }
    agentsHooks.changed()
    return status()
  }

  const attach = (input: unknown): HermesRouteStatus => {
    const parsed = attachment.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'hermes_contract_failed')
    const { parent: current } = reconcileAgents()
    if (current.state === 'connected' && current.profile !== parsed.data.profile)
      throw new StandaloneGatewayError(409, 'hermes_profile_conflict')
    if (
      current.state === 'connected' &&
      (current.protocolVersion === 2 ||
        (parsed.data.action === 'disconnect' && current.adapterVersion !== parsed.data.adapterVersion))
    )
      throw new StandaloneGatewayError(409, 'hermes_contract_failed')
    return persist(
      parsed.data.action === 'connect'
        ? {
            schemaVersion: 1,
            state: 'connected',
            adapterVersion: parsed.data.adapterVersion,
            profile: parsed.data.profile,
            verifiedAt: now().toISOString()
          }
        : { schemaVersion: 1, state: 'disconnected' }
    )
  }

  const attachTyped = (input: unknown): HermesRouteStatus => {
    const parsed = typedAttachment.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'hermes_contract_failed')
    const { parent: current } = reconcileAgents()
    const remaining = parsed.data.deadlineMs - now().getTime()
    if (remaining <= 0 || remaining > 10_000) throw new StandaloneGatewayError(409, 'hermes_contract_failed')
    const { profile, adapterVersion } = parsed.data
    if (current.state === 'connected' && current.profile !== profile)
      throw new StandaloneGatewayError(409, 'hermes_profile_conflict')
    if (parsed.data.action !== 'connect') {
      if (
        current.state !== 'connected' ||
        current.protocolVersion !== 2 ||
        current.routeId !== parsed.data.routeId ||
        (parsed.data.action === 'disconnect' && current.adapterVersion !== adapterVersion)
      )
        throw new StandaloneGatewayError(409, 'hermes_contract_failed')
      const photo = boundPhotoReceipt(current)
      if (photo) retirePhotoRoute(photo.routeId)
      return persist(
        parsed.data.action === 'disconnect'
          ? { schemaVersion: 1, state: 'disconnected' }
          : { schemaVersion: 1, state: 'connected', adapterVersion, profile, verifiedAt: now().toISOString() }
      )
    }
    const capabilities = parsed.data.capabilities
    if (
      current.state === 'connected' &&
      current.protocolVersion === 2 &&
      current.adapterVersion === adapterVersion &&
      current.capabilities.length === capabilities.length &&
      current.capabilities.every((capability, index) => capability === capabilities[index])
    )
      return current
    const photo = boundPhotoReceipt(current)
    if (photo) retirePhotoRoute(photo.routeId)
    return persist({
      schemaVersion: 2,
      state: 'connected',
      adapterVersion,
      profile,
      verifiedAt: now().toISOString(),
      routeId: randomUUID(),
      capabilities
    })
  }

  const parseTurn = (input: unknown): Extract<GatewayRequest, { type: 'turn' }> => {
    const parsed = turnSchema.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'gateway_malformed')
    const current = status()
    if (current.state !== 'connected' || current.profile !== parsed.data.profile || current.protocolVersion === 2)
      throw new StandaloneGatewayError(403, 'hermes_profile_refused')
    return asTurn(parsed.data)
  }

  const isSameV1Route = (captured: HermesRouteStatus): boolean => {
    const current = status()
    return (
      captured.state === 'connected' &&
      captured.protocolVersion !== 2 &&
      current.state === 'connected' &&
      current.protocolVersion !== 2 &&
      current.profile === captured.profile &&
      current.adapterVersion === captured.adapterVersion &&
      current.verifiedAt === captured.verifiedAt
    )
  }

  const requireTypedRoute = (profile: string, routeId: string): void => {
    const current = status()
    if (
      current.state !== 'connected' ||
      current.protocolVersion !== 2 ||
      current.profile !== profile ||
      current.routeId !== routeId
    )
      throw new StandaloneGatewayError(403, 'hermes_profile_refused')
  }

  const parseTypedTurn = (input: unknown) => {
    const parsed = typedTurn.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'gateway_malformed')
    requireTypedRoute(parsed.data.profile, parsed.data.routeId)
    return { request: { ...asTurn(parsed.data), typedRouteId: parsed.data.routeId }, routeId: parsed.data.routeId }
  }

  const parseMediaTurn = (input: unknown) => {
    const parsed = mediaTurn.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'gateway_malformed')
    const { profile, routeId, chat: waId, kind, media } = parsed.data
    requireTypedRoute(profile, routeId)
    const chat = getChatByWaId(storage, waId)
    if (!chat || chat.type !== kind || !canReceiveMedia(routeId, chat.chatId))
      throw new StandaloneGatewayError(409, 'media_unavailable')
    const attachment = decodeDirectMedia(media)
    if (!attachment) throw new StandaloneGatewayError(400, 'gateway_malformed')
    return { request: { ...asTurn(parsed.data), typedRouteId: routeId, attachments: [attachment] }, routeId }
  }

  const bindDelivery = (input: z.infer<typeof deliveryBinding>) => {
    requireTypedRoute(input.profile, input.routeId)
    const chat = getChatByWaId(storage, input.chat)
    if (!chat) throw new StandaloneGatewayError(409, 'delivery_unavailable')
    return { routeId: input.routeId, chatId: chat.chatId, mid: input.mid, id: input.id }
  }

  const claimTyped = (input: unknown) => {
    const parsed = deliveryBinding.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'gateway_malformed')
    const claimed = delivery.claim(bindDelivery(parsed.data))
    if (!claimed) throw new StandaloneGatewayError(409, 'delivery_unavailable')
    return claimed
  }

  const ackTyped = (input: unknown): void => {
    const parsed = deliveryAck.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'gateway_malformed')
    if (!delivery.ack({ ...bindDelivery(parsed.data), outcome: parsed.data.outcome }))
      throw new StandaloneGatewayError(409, 'delivery_unavailable')
  }

  function requireScheduler(scope: ReminderScope): void {
    if (!sameReminderScope(currentReminderScope(), scope))
      throw new StandaloneGatewayError(403, 'hermes_profile_refused')
  }

  async function pollReminder(input: unknown, run: (occurrence: ReminderOccurrence) => Promise<TurnReply | null>) {
    const parsed = schedulerScope.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'gateway_malformed')
    requireScheduler(parsed.data)
    return reminders.poll(parsed.data, run)
  }

  function claimReminder(input: unknown) {
    const parsed = schedulerClaim.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'gateway_malformed')
    requireScheduler(parsed.data)
    const result = reminders.claim(parsed.data, parsed.data.id)
    if (!result) throw new StandaloneGatewayError(409, 'delivery_unavailable')
    return result
  }

  function ackReminder(input: unknown): void {
    const parsed = schedulerAck.safeParse(input)
    if (!parsed.success) throw new StandaloneGatewayError(400, 'gateway_malformed')
    requireScheduler(parsed.data)
    if (!reminders.ack(parsed.data, parsed.data.id, parsed.data.outcome))
      throw new StandaloneGatewayError(409, 'delivery_unavailable')
  }

  return {
    status,
    authorized,
    /** The loaded credential the adapter uses. Agents quote hashes are HMACs under it. It must differ from the owner
     *  and link credentials. */
    gatewayToken: token,
    agentsStatus,
    agentsHeld,
    healAgents,
    agentsPolled,
    agentsDoor,
    attachAgents,
    onAgents(hooks: typeof agentsHooks) {
      agentsHooks = hooks
      // An owed cleanup lives in memory only. After a restart it is owed again, and cancelling twice is harmless.
      const revoked = agentsRevoked.safeParse(readState(agentsActivationPath)).data
      if (!revoked) return
      cleanupDue = true
      receiptDue = revoked.receiptDue
    },
    stopAgentsLease() {
      clearTimeout(agentsLapse)
    },
    photoStatus,
    photoSelected: () => existsSync(photoReceiptPath),
    photoCutoff,
    authorizedPhotoRoute,
    attachPhoto,
    attach,
    attachTyped,
    parseTurn,
    isSameV1Route,
    parseTypedTurn,
    parseMediaTurn,
    claimTyped,
    ackTyped,
    delivery,
    canDeliverDocument,
    canDeliverPhoto,
    canDeliverPhotoReport,
    canReceiveMedia,
    reminderScopeFor,
    mayRunReminder,
    pollReminder,
    claimReminder,
    ackReminder
  }
}

export type StandaloneGateway = ReturnType<typeof createStandaloneGateway>
