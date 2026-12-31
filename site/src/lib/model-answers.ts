/* One validator for every model configuration and status answer, read or write
   (docs/trd/dashboard-state.md#shared-model-editor). Anything it refuses is a failed answer. */

type Fields = Record<string, unknown>
const isRecord = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isString = (value: unknown) => typeof value === 'string'
const isBoolean = (value: unknown) => typeof value === 'boolean'
const isAmount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0
const optional = (value: unknown, valid: (value: unknown) => boolean) => value === undefined || valid(value)
const oneOf = (value: unknown, allowed: readonly string[]) => typeof value === 'string' && allowed.includes(value)
export const isUuid = (value: unknown) =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
const isId = (value: unknown) => value === null || isUuid(value)
/** A name the core never leaves empty. */
const isName = (value: unknown) => typeof value === 'string' && value !== ''

const isTarget = (value: unknown) =>
  isRecord(value) &&
  ['provider', 'model', 'baseUrl'].every((key) => isName(value[key])) &&
  ['effort', 'deepEffort'].every((key) => isString(value[key])) &&
  ['usdPerMTokIn', 'usdPerMTokOut', 'usdPerMTokCached'].every((key) => isAmount(value[key])) &&
  isBoolean(value.credentialConfigured) &&
  optional(value.imageInput, isBoolean)

const isMedia = (value: unknown) =>
  isRecord(value) && value.provider === 'gemini' && isName(value.model) && isBoolean(value.credentialConfigured)

/** The same values, whatever the order of their keys. */
const same = (a: unknown, b: unknown): boolean =>
  a === b ||
  (isRecord(a) &&
    isRecord(b) &&
    [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => same(a[key], b[key])))

const keeps = (apiKey: unknown, saved: unknown) =>
  apiKey === null ? saved === false : apiKey === undefined || apiKey === '' || saved === true

/** Does the saved role hold what was submitted? A choice that was not sent may be anything. */
function holds(sent: unknown, saved: unknown): boolean {
  if (sent === null) return saved === null || saved === undefined
  if (!isRecord(sent) || !isRecord(saved)) return false
  const { apiKey, ...values } = sent
  return (
    keeps(apiKey, saved.credentialConfigured) &&
    Object.entries(values).every(([key, value]) => saved[key] === (key === 'model' ? String(value).trim() : value))
  )
}

/** Whether the readback of a save answers that save. An omitted media role is kept by the core. */
export function confirmsSave(
  body: { main: unknown; fallback: unknown; media?: unknown },
  state: { saved: unknown }
): boolean {
  const saved = state.saved
  return (
    isRecord(saved) &&
    holds(body.main, saved.main) &&
    holds(body.fallback, saved.fallback) &&
    (body.media === undefined || holds(body.media, saved.media))
  )
}

/** Both reply roles are always named, and the media role whenever the core offers it. */
const isPair = (value: unknown, media: boolean) =>
  value === null ||
  (isRecord(value) &&
    (value.main === null || isTarget(value.main)) &&
    (value.fallback === null || isTarget(value.fallback)) &&
    (value.media === null || (value.media === undefined ? !media : isMedia(value.media))))

export function isConfigAnswer(value: unknown): boolean {
  if (!isRecord(value) || value.schemaVersion !== 1) return false
  const { savedRevision, appliedRevision, activation, configuration, saved, applied, optionalRoles } = value
  const media = optionalRoles !== undefined
  const shaped =
    (!media || (Array.isArray(optionalRoles) && optionalRoles.every(isString))) &&
    optional(value.supportsImageInput, isBoolean) &&
    optional(value.cachedStatus, isBoolean) &&
    oneOf(configuration, ['setup_required', 'configured', 'invalid', 'pending_activation']) &&
    oneOf(activation, ['idle', 'requested', 'starting']) &&
    (value.lastFailure === null || isString(value.lastFailure)) &&
    isId(savedRevision) &&
    isId(appliedRevision) &&
    isPair(saved, media) &&
    isPair(applied, media)
  if (!shaped) return false
  // An unreadable store has no pairs to agree with its revisions, and nothing of it is being activated.
  if (configuration === 'invalid') return saved === null && applied === null && activation === 'idle'
  const main = isRecord(applied) && isRecord(applied.main) ? applied.main : null
  const moved = savedRevision !== appliedRevision
  const settled = main?.credentialConfigured === true ? 'configured' : 'setup_required'
  return (
    (moved || same(saved, applied)) &&
    configuration === (moved ? 'pending_activation' : settled) &&
    (savedRevision === null) === (saved === null) &&
    (appliedRevision === null) === (applied === null) &&
    (appliedRevision === null || savedRevision !== null) &&
    (activation === 'idle' || (moved && savedRevision !== null))
  )
}

const isStatusRole = (value: unknown) =>
  isRecord(value) &&
  oneOf(value.role, ['main', 'fallback']) &&
  isString(value.model) &&
  isRecord(value.check) &&
  oneOf(value.check.state, ['ok', 'auth_failed', 'unreachable', 'unsupported']) &&
  isString(value.check.checkedAt) &&
  optional(value.check.detail, isString) &&
  (value.lastCall === null ||
    (isRecord(value.lastCall) &&
      isString(value.lastCall.at) &&
      isBoolean(value.lastCall.ok) &&
      optional(value.lastCall.failureKind, isString))) &&
  optional(
    value.balance,
    (balance) =>
      isRecord(balance) &&
      optional(balance.remainingUsd, (n) => typeof n === 'number') &&
      optional(balance.keyLimitRemainingUsd, (n) => typeof n === 'number') &&
      optional(balance.keyLimitReset, isString)
  )

/** A standalone answer always names the revision it is about, or null. A host answer names when its settings started. */
export function isStatusAnswer(value: unknown, standalone = false): boolean {
  return (
    isRecord(value) &&
    (standalone ? value.revision === null || isId(value.revision) : typeof value.appliedAt === 'string') &&
    Array.isArray(value.roles) &&
    value.roles.every(isStatusRole)
  )
}

/** A host status belongs to the running settings that it names. It is compared while drawing too, so that an earlier
 *  one is not on a new card for one frame. A standalone status is bound to its revision elsewhere. */
export const drawnStatus = <T extends { appliedAt?: string; roles: unknown[] }>(
  status: T | null,
  applied: string | undefined,
  standalone: boolean
): T | { roles: [] } | null =>
  standalone || !status?.appliedAt || status.appliedAt === applied ? status : { roles: [] }
