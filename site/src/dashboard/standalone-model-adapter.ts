/* The standalone side of the shared model editor (docs/trd/dashboard-state.md#shared-model-editor). Pure: the
   draft holds the values as they were read plus only the owner's changes, so a save cannot reset anything else. */
import type { DeploymentModel, ModelStatus } from '../../../src/config/dashboard-types.js'
import type {
  StandaloneConfigState,
  StandaloneConfiguration,
  StandaloneMediaInput,
  StandaloneModelInput,
  StandaloneModelPair,
  StandaloneModelTarget
} from '../lib/core.js'

export type ReplyRole = 'main' | 'fallback'

export interface RoleValues {
  enabled: boolean
  provider: string
  model: string
  baseUrl: string
  effort: string
  deepEffort: string
  priceIn: string
  priceOut: string
  priceCached: string
  /** Undefined means the provider default of the saved target. */
  imageInput: boolean | undefined
  clearKey: boolean
  /** The owner's choice to send the saved key to a changed provider or endpoint. */
  keepKey: boolean
}
export interface MediaValues {
  enabled: boolean
  model: string
  clearKey: boolean
}
export interface ModelDraft {
  revision: string | null
  saved: StandaloneModelPair | null
  main: Partial<RoleValues>
  fallback: Partial<RoleValues>
  media: Partial<MediaValues>
}
export type Keys = Partial<Record<ReplyRole | 'media', string>>
/** Which key fields hold something. Never the keys themselves. */
export type Typed = Partial<Record<ReplyRole | 'media', boolean>>

const textFields = ['provider', 'model', 'baseUrl', 'effort', 'deepEffort'] as const
const priceFields = [
  ['priceIn', 'usdPerMTokIn', 'input price', 'Input price'],
  ['priceOut', 'usdPerMTokOut', 'output price', 'Output price'],
  ['priceCached', 'usdPerMTokCached', 'cached price', 'Cached price']
] as const
const fieldNames: Record<(typeof textFields)[number], string> = {
  provider: 'API provider',
  model: 'Model ID',
  baseUrl: 'API endpoint',
  effort: 'Normal effort',
  deepEffort: 'Deep effort'
}
const roles = [
  ['main', 'primary'],
  ['fallback', 'fallback']
] as const
const roleTitles = { main: 'Primary Model', fallback: 'Fallback Model', media: 'Media Model' } as const
/** The recommended first choice. Nothing is written until the owner saves. */
const recommended = { provider: 'anthropic', baseUrl: 'https://api.anthropic.com' }

export const seedDraft = (state: StandaloneConfigState): ModelDraft => ({
  revision: state.savedRevision,
  saved: state.saved,
  main: {},
  fallback: {},
  media: {}
})

/** Only a complete valid readback can be a baseline to save over. */
export const isComplete = (state: StandaloneConfigState): boolean =>
  state.configuration !== 'invalid' && (state.savedRevision === null || state.saved !== null)

/** A readback of the same revision refreshes what was read. A newer revision leaves the draft stale. One that lost
 *  an offered role keeps the complete baseline. */
export const followDraft = (draft: ModelDraft, state: StandaloneConfigState, offered?: Capabilities): ModelDraft =>
  isComplete(state) && !lostCapability(offered, state) && draft.revision === state.savedRevision
    ? { ...draft, saved: state.saved }
    : draft

function readRole(draft: ModelDraft, role: ReplyRole): RoleValues {
  const target = draft.saved?.[role]
  return {
    enabled: role === 'main' || Boolean(target),
    provider: target?.provider ?? recommended.provider,
    model: target?.model ?? '',
    baseUrl: target?.baseUrl ?? recommended.baseUrl,
    effort: target?.effort ?? '',
    deepEffort: target?.deepEffort ?? '',
    priceIn: target ? String(target.usdPerMTokIn) : '',
    priceOut: target ? String(target.usdPerMTokOut) : '',
    priceCached: target ? String(target.usdPerMTokCached) : '',
    imageInput: target?.imageInput,
    clearKey: false,
    keepKey: false
  }
}

/** A key belongs to the provider and endpoint it was entered for. */
export const sameEndpoint = (a: { provider: string; baseUrl: string }, b: { provider: string; baseUrl: string }) =>
  a.provider.trim() === b.provider.trim() && a.baseUrl.trim() === b.baseUrl.trim()

const sameTarget = (a: RoleValues, b: { provider: string; model: string; baseUrl: string }) =>
  a.provider.trim() === b.provider.trim() && a.model.trim() === b.model.trim() && a.baseUrl.trim() === b.baseUrl.trim()

export function formRole(draft: ModelDraft, role: ReplyRole): RoleValues {
  const values = { ...readRole(draft, role), ...draft[role] }
  const target = draft.saved?.[role]
  // The recommended endpoint goes with Anthropic. An endpoint the owner typed stays.
  if (!target && draft[role].baseUrl === undefined && values.provider !== recommended.provider) values.baseUrl = ''
  // The saved image choice belongs to the saved target only.
  values.imageInput = draft[role].imageInput ?? (target && sameTarget(values, target) ? target.imageInput : undefined)
  return values
}

export function editRole(draft: ModelDraft, role: ReplyRole, patch: Partial<RoleValues>): ModelDraft {
  const edit = { ...draft[role], ...patch }
  const before = formRole(draft, role)
  const next = formRole({ ...draft, [role]: edit }, role)
  // An explicit image choice and a choice about the saved key belong to one target.
  if (!sameTarget(next, before)) delete edit.imageInput
  if (!sameEndpoint(next, before)) delete edit.keepKey
  return { ...draft, [role]: edit }
}

function readMedia(draft: ModelDraft): MediaValues {
  const media = draft.saved?.media
  return { enabled: Boolean(media), model: media?.model ?? '', clearKey: false }
}

export const formMedia = (draft: ModelDraft): MediaValues => ({ ...readMedia(draft), ...draft.media })

export const editMedia = (draft: ModelDraft, patch: Partial<MediaValues>): ModelDraft => ({
  ...draft,
  media: { ...draft.media, ...patch }
})

function parsePrice(text: string): number | null {
  const trimmed = text.trim()
  if (trimmed === '') return 0
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : null
}

/** The saved key of this role would go to a provider or endpoint it was not saved for. */
export function movesSavedKey(draft: ModelDraft, role: ReplyRole, typed: Typed = {}): boolean {
  const values = formRole(draft, role)
  const target = draft.saved?.[role]
  if (!values.enabled || !target?.credentialConfigured || values.clearKey || typed[role]) return false
  return !sameEndpoint(values, target)
}

export function priceProblem(draft: ModelDraft): string | null {
  for (const role of ['main', 'fallback'] as const) {
    const values = formRole(draft, role)
    if (!values.enabled) continue
    const read = readRole(draft, role)
    for (const [field, , label] of priceFields)
      if (values[field] !== read[field] && parsePrice(values[field]) === null)
        return `${role} ${label} must be a number at or above 0.`
  }
  return null
}

const keyPatch = (clear: boolean, key: string | undefined) => (clear ? { apiKey: null } : key ? { apiKey: key } : {})

function roleInput(
  draft: ModelDraft,
  role: ReplyRole,
  supportsImageInput: boolean,
  key: string | undefined
): StandaloneModelInput | null {
  const values = formRole(draft, role)
  if (!values.enabled) return null
  const target = draft.saved?.[role]
  // A saved revision without this role, and no edit of it and no typed key: it stays disabled.
  if (!target && draft.revision !== null && Object.keys(draft[role]).length === 0 && !key) return null
  const read = readRole(draft, role)
  const text = (field: (typeof textFields)[number]) =>
    values[field] === read[field] ? read[field] : values[field].trim()
  const price = ([field, name]: (typeof priceFields)[number]) =>
    target && values[field] === read[field] ? target[name] : (parsePrice(values[field]) ?? 0)
  return {
    ...(supportsImageInput && values.imageInput !== undefined ? { imageInput: values.imageInput } : {}),
    provider: text('provider'),
    model: text('model'),
    baseUrl: text('baseUrl'),
    effort: text('effort'),
    deepEffort: text('deepEffort'),
    usdPerMTokIn: price(priceFields[0]),
    usdPerMTokOut: price(priceFields[1]),
    usdPerMTokCached: price(priceFields[2]),
    ...keyPatch(values.clearKey, key)
  }
}

function mediaInput(draft: ModelDraft, key: string | undefined): StandaloneMediaInput | null {
  const values = formMedia(draft)
  return values.enabled ? { provider: 'gemini', model: values.model.trim(), ...keyPatch(values.clearKey, key) } : null
}

/** One revision with all roles. `state` is the newest readback: only what it offers is sent. */
export function saveBody(draft: ModelDraft, state: StandaloneConfigState, keys: Keys = {}) {
  const images = state.supportsImageInput === true
  // An omitted media role is kept by the core, so send it only when it was read or edited.
  const media =
    state.optionalRoles?.includes('media') &&
    (draft.saved === null || draft.saved.media !== undefined || Object.keys(draft.media).length > 0)
  return {
    expectedRevision: draft.revision,
    main: roleInput(draft, 'main', images, keys.main),
    fallback: roleInput(draft, 'fallback', images, keys.fallback),
    ...(media ? { media: mediaInput(draft, keys.media) } : {})
  }
}

export interface Capabilities {
  media: boolean
  images: boolean
}
export const capabilities = (state: StandaloneConfigState): Capabilities => ({
  media: state.optionalRoles?.includes('media') === true,
  images: state.supportsImageInput === true
})

export const lostCapability = (offered: Capabilities | undefined, state: StandaloneConfigState): boolean => {
  const now = capabilities(state)
  return Boolean((offered?.media && !now.media) || (offered?.images && !now.images))
}

/** Why the draft cannot be saved now, in words. */
export function saveProblem(
  draft: ModelDraft,
  state: StandaloneConfigState,
  { offered, typed = {} }: { offered?: Capabilities; typed?: Typed } = {}
): string | null {
  if (!isComplete(state)) return 'The stored model settings cannot be read completely, so nothing can be saved.'
  if (lostCapability(offered, state))
    return 'An older core may be running, which could drop media or image settings. Check it, then reload this page.'
  for (const [role, name] of roles) {
    // Only presence matters here, so any text stands for a typed key.
    const input = roleInput(draft, role, false, typed[role] ? 'typed' : undefined)
    if (input && (!input.model || !input.baseUrl))
      return `Enter a model ID and an endpoint for the ${name} model before saving.`
  }
  const media = saveBody(draft, state).media
  if (media && !media.model) return 'Enter a model ID for the media model before saving.'
  for (const [role, name] of roles)
    if (movesSavedKey(draft, role, typed) && !formRole(draft, role).keepKey)
      return `Choose what happens to the saved key of the ${name} model before saving.`
  return priceProblem(draft)
}

const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b)

function ownerChanged(draft: ModelDraft, role: ReplyRole | 'media', typed: Typed): boolean {
  if (typed[role]) return true
  return role === 'media'
    ? differs(formMedia(draft), readMedia(draft))
    : differs(formRole(draft, role), readRole(draft, role))
}

/** Whether the draft holds a change of the owner that no save has taken. */
export const isDirty = (draft: ModelDraft, typed: Typed = {}): boolean =>
  (['main', 'fallback', 'media'] as const).some((role) => ownerChanged(draft, role, typed))

/** Roles that the owner and another session both changed. The draft cannot move over those. */
export function conflicts(draft: ModelDraft, state: StandaloneConfigState, typed: Typed = {}): string[] {
  return ([...roles.map(([role]) => role), 'media'] as const)
    .filter((role) => differs(draft.saved?.[role] ?? null, state.saved?.[role] ?? null))
    .filter((role) => ownerChanged(draft, role, typed))
    .map((role) => roleTitles[role])
}

/** Move the owner's changed roles onto a newer revision. Call only without conflicts. */
export function rebaseDraft(draft: ModelDraft, state: StandaloneConfigState, typed: Typed = {}): ModelDraft {
  const next = seedDraft(state)
  return {
    ...next,
    main: ownerChanged(draft, 'main', typed) ? draft.main : next.main,
    fallback: ownerChanged(draft, 'fallback', typed) ? draft.fallback : next.fallback,
    media: ownerChanged(draft, 'media', typed) ? draft.media : next.media
  }
}

export interface RoleDifference {
  role: string
  fields: string[]
}

/** Which roles of the draft differ from the newer saved revision, by field name and key presence only. */
export function differences(draft: ModelDraft, state: StandaloneConfigState, typed: Typed = {}): RoleDifference[] {
  const theirs = seedDraft(state)
  const result: RoleDifference[] = []
  const keyFields = (role: ReplyRole | 'media', cleared: boolean) => [
    ...(cleared || draft.saved?.[role]?.credentialConfigured !== state.saved?.[role]?.credentialConfigured
      ? ['Saved key']
      : []),
    ...(typed[role] ? ['New key'] : [])
  ]
  for (const [name] of roles) {
    const mine = formRole(draft, name)
    const other = formRole(theirs, name)
    const fields: string[] = []
    if (mine.enabled !== other.enabled) fields.push('On or off')
    // A role that is switched off keeps its fields, so what changed beneath it is still told. With its model ID
    // cleared too, the fields that the other session changed are those that differ from what this draft read.
    const emptied = !mine.enabled && !mine.model.trim()
    if (other.enabled && (!emptied || draft.saved?.[name])) {
      const own = emptied ? readRole(draft, name) : mine
      for (const field of textFields) if (own[field].trim() !== other[field]) fields.push(fieldNames[field])
      for (const [field, , , title] of priceFields) if (own[field] !== other[field]) fields.push(title)
      if (own.imageInput !== other.imageInput) fields.push('Image input')
      fields.push(...keyFields(name, mine.clearKey))
    }
    if (fields.length) result.push({ role: roleTitles[name], fields })
  }
  const mine = formMedia(draft)
  const other = formMedia(theirs)
  const fields: string[] = []
  if (mine.enabled !== other.enabled) fields.push('On or off')
  const emptied = !mine.enabled && !mine.model.trim()
  if (other.enabled && (!emptied || draft.saved?.media)) {
    if ((emptied ? readMedia(draft) : mine).model.trim() !== other.model) fields.push('Model ID')
    fields.push(...keyFields('media', mine.clearKey))
  }
  if (fields.length) result.push({ role: roleTitles.media, fields })
  return result
}

/** A status answer counts for a card only when it names the applied revision and that card's model. */
export function boundStatus(status: ModelStatus | null, state: StandaloneConfigState): ModelStatus | null {
  if (!status) return null
  if (status.revision !== state.appliedRevision) return { roles: [] }
  return { ...status, roles: status.roles.filter((entry) => entry.model === state.applied?.[entry.role]?.model) }
}

export function configurationLabel(configuration: StandaloneConfiguration | undefined): string {
  switch (configuration) {
    case 'configured':
      return 'Configured'
    case 'pending_activation':
      return 'Saved, waiting to apply'
    case 'invalid':
      return 'Invalid'
    case 'setup_required':
      return 'Setup required'
    default:
      return 'Checking…'
  }
}

export const shortRevision = (revision: string | null): string => (revision ? revision.slice(0, 12) : '—')

export interface SaveStateView {
  word: 'Saved' | 'Applying' | 'Active' | 'Failed' | 'Unknown'
  message: string
  running: string
}

export function saveState(
  state: StandaloneConfigState,
  {
    applying,
    timedOut,
    lateSave,
    unconfirmed,
    offline,
    runs
  }: {
    applying: boolean
    timedOut: boolean
    lateSave?: boolean
    unconfirmed?: boolean
    /** The last read failed, so nothing is claimed about what runs. */
    offline?: boolean
    runs?: boolean
  }
): SaveStateView | null {
  // The caller says `applying` only of an accepted activation. A readback that shows one has accepted it too.
  const busy = applying || state.activation !== 'idle'
  if (!busy && !unconfirmed && !timedOut && state.savedRevision === null && state.configuration !== 'invalid')
    return null
  const applied = state.activation === 'idle' && state.savedRevision === state.appliedRevision
  const view = (word: SaveStateView['word'], message: string): SaveStateView => ({
    word,
    message,
    running: runningLine(state, runs, word, unconfirmed || timedOut || offline)
  })
  if (unconfirmed) return view('Unknown', 'No readback confirms the current state. Refresh to read it again.')
  // An expired deadline outranks what was read before it.
  if (timedOut)
    return view(
      'Unknown',
      `${lateSave ? 'Save' : 'Activation'} status unknown after 60 seconds. Refresh before trying again.`
    )
  if (busy) return view('Applying', 'Activating… rechecking the readback for up to 60 seconds.')
  if (state.configuration === 'invalid') return view('Failed', 'The stored model settings are invalid.')
  if (applied && !state.lastFailure)
    return view(
      'Active',
      state.configuration === 'configured' ? 'Running the saved revision.' : 'Setup is still required.'
    )
  if (state.lastFailure) return view('Failed', 'Activation failed. The previous applied revision is unchanged.')
  return view('Saved', 'The saved revision is not applied yet. Apply it, then wait for the readback to confirm.')
}

function runningLine(
  state: StandaloneConfigState,
  runs: boolean | undefined,
  word: SaveStateView['word'],
  doubted: boolean | undefined
): string {
  const id = state.appliedRevision
  // In doubt, the last readback says what was applied then and nothing about now.
  if (doubted) {
    const known = state.configuration === 'invalid' && !runs ? 'recorded' : 'confirmed'
    const last = id ? `Last ${known} applied revision ${shortRevision(id)}. ` : ''
    return last + 'Which revision runs now is not known.'
  }
  if (state.configuration === 'invalid') {
    if (!id) return 'The saved state cannot be read, so it is not known which revision runs.'
    const confirmed = runs ? 'The core confirms that it still runs.' : 'The core has not confirmed that it runs.'
    return `Last recorded applied revision ${shortRevision(id)}. ${confirmed}`
  }
  if (!id) return 'No revision runs yet.'
  return `Revision ${shortRevision(id)} ${word === 'Active' ? 'is running' : 'still runs'}.`
}

function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return 'Not set'
  }
}

/** A model card of what runs, from the applied target. Without a primary key the core runs neither role. */
export function cardModel(
  target: StandaloneModelTarget | null | undefined,
  running = Boolean(target?.credentialConfigured)
): DeploymentModel {
  const effort = target?.effort || 'Provider default'
  const connections: Record<string, string> = {
    anthropic: 'Anthropic API',
    'openai-compatible': 'OpenAI-compatible API'
  }
  return {
    model: target?.model || 'Not set',
    connection: target ? (connections[target.provider] ?? target.provider) : 'Not set',
    endpoint: target ? originOf(target.baseUrl) : 'Not set',
    effort,
    deepEffort: target?.deepEffort || effort,
    credential: target?.credentialConfigured ? 'Saved key' : 'No key',
    configured: running && Boolean(target?.credentialConfigured)
  }
}
