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
const isId = (value: unknown) => value === null || (typeof value === 'string' && value !== '')

const isTarget = (value: unknown) =>
  isRecord(value) &&
  ['provider', 'model', 'baseUrl', 'effort', 'deepEffort'].every((key) => isString(value[key])) &&
  ['usdPerMTokIn', 'usdPerMTokOut', 'usdPerMTokCached'].every((key) => isAmount(value[key])) &&
  isBoolean(value.credentialConfigured) &&
  optional(value.imageInput, isBoolean)

const isMedia = (value: unknown) =>
  isRecord(value) && value.provider === 'gemini' && isString(value.model) && isBoolean(value.credentialConfigured)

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
  // An unreadable store has no pairs to agree with its revisions.
  if (configuration === 'invalid') return true
  return (
    (savedRevision === null) === (saved === null) &&
    (appliedRevision === null) === (applied === null) &&
    (configuration === 'pending_activation') === (savedRevision !== appliedRevision) &&
    (activation === 'idle' || savedRevision !== appliedRevision)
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

export function isStatusAnswer(value: unknown): boolean {
  return isRecord(value) && Array.isArray(value.roles) && value.roles.every(isStatusRole)
}
