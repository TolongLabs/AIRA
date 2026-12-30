/* The standalone side of the shared model editor (docs/trd/dashboard-state.md#shared-model-editor). Pure: the
   draft holds the values as they were read plus only the owner's changes, so a save cannot reset anything else. */
import type { DeploymentModel } from '../../../src/config/dashboard-types.js'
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
/** The recommended first choice. Nothing is written until the owner saves. */
const recommended = { provider: 'anthropic', baseUrl: 'https://api.anthropic.com' }

export const seedDraft = (state: StandaloneConfigState): ModelDraft => ({
  revision: state.savedRevision,
  saved: state.saved,
  main: {},
  fallback: {},
  media: {}
})

/** A readback of the same revision refreshes what was read. A newer revision leaves the draft stale. */
export const followDraft = (draft: ModelDraft, state: StandaloneConfigState): ModelDraft =>
  draft.revision === state.savedRevision ? { ...draft, saved: state.saved } : draft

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
    clearKey: false
  }
}

const sameTarget = (a: RoleValues, b: { provider: string; model: string; baseUrl: string }) =>
  a.provider.trim() === b.provider.trim() && a.model.trim() === b.model.trim() && a.baseUrl.trim() === b.baseUrl.trim()

export function formRole(draft: ModelDraft, role: ReplyRole): RoleValues {
  const values = { ...readRole(draft, role), ...draft[role] }
  const target = draft.saved?.[role]
  // The saved image choice belongs to the saved target only.
  values.imageInput = draft[role].imageInput ?? (target && sameTarget(values, target) ? target.imageInput : undefined)
  return values
}

export function editRole(draft: ModelDraft, role: ReplyRole, patch: Partial<RoleValues>): ModelDraft {
  const edit = { ...draft[role], ...patch }
  // An explicit image choice does not carry over to another target.
  if (!sameTarget({ ...formRole(draft, role), ...patch }, formRole(draft, role))) delete edit.imageInput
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
  // A saved revision without this role, and no edit of it: it stays disabled.
  if (!target && draft.revision !== null && Object.keys(draft[role]).length === 0) return null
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

function changes<T extends object>(edit: Partial<T>, read: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(edit).filter(([field, value]) => value !== read[field as keyof T])
  ) as Partial<T>
}

/** Move the owner's changes, and only those, onto a newer saved revision. */
export function rebaseDraft(draft: ModelDraft, state: StandaloneConfigState): ModelDraft {
  const role = (name: ReplyRole) => {
    const edit = changes(draft[name], readRole(draft, name))
    // Changes to a role keep it on or off as the owner saw it.
    return Object.keys(edit).length ? { ...edit, enabled: formRole(draft, name).enabled } : edit
  }
  const media = changes(draft.media, readMedia(draft))
  return {
    ...seedDraft(state),
    main: role('main'),
    fallback: role('fallback'),
    media: Object.keys(media).length ? { ...media, enabled: formMedia(draft).enabled } : media
  }
}

export interface RoleDifference {
  role: string
  fields: string[]
}

/** Which roles of the draft differ from the newer saved revision, by field name only. */
export function differences(draft: ModelDraft, state: StandaloneConfigState): RoleDifference[] {
  const theirs = seedDraft(state)
  const result: RoleDifference[] = []
  for (const [name, label] of [
    ['main', 'Primary Model'],
    ['fallback', 'Fallback Model']
  ] as const) {
    const mine = formRole(draft, name)
    const other = formRole(theirs, name)
    const fields: string[] = []
    if (mine.enabled !== other.enabled) fields.push('On or off')
    else if (mine.enabled) {
      for (const field of textFields) if (mine[field].trim() !== other[field]) fields.push(fieldNames[field])
      for (const [field, , , title] of priceFields) if (mine[field] !== other[field]) fields.push(title)
      if (mine.imageInput !== other.imageInput) fields.push('Image input')
      if (mine.clearKey) fields.push('Saved key')
    }
    if (fields.length) result.push({ role: label, fields })
  }
  const mine = formMedia(draft)
  const other = formMedia(theirs)
  const fields = [
    ...(mine.enabled !== other.enabled ? ['On or off'] : []),
    ...(mine.enabled && other.enabled && mine.model.trim() !== other.model ? ['Model ID'] : []),
    ...(mine.clearKey ? ['Saved key'] : [])
  ]
  if (fields.length) result.push({ role: 'Media Model', fields })
  return result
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
  { applying, timedOut }: { applying: boolean; timedOut: boolean }
): SaveStateView | null {
  const busy = applying || (state.activation !== 'idle' && !timedOut)
  if (!busy && state.savedRevision === null) return null
  const applied = state.activation === 'idle' && state.savedRevision === state.appliedRevision
  const view = (word: SaveStateView['word'], message: string): SaveStateView => ({
    word,
    message,
    running: state.appliedRevision
      ? `Revision ${shortRevision(state.appliedRevision)} ${word === 'Active' ? 'is running' : 'still runs'}.`
      : 'No revision runs yet.'
  })
  if (busy) return view('Applying', 'Activating… rechecking the readback for up to 60 seconds.')
  if (state.configuration === 'invalid') return view('Failed', 'The stored model settings are invalid.')
  if (applied && !state.lastFailure)
    return view(
      'Active',
      state.configuration === 'configured' ? 'Running the saved revision.' : 'Setup is still required.'
    )
  if (state.lastFailure) return view('Failed', 'Activation failed. The previous applied revision is unchanged.')
  if (timedOut) return view('Unknown', 'Activation status unknown after 60 seconds. Refresh before trying again.')
  return view('Saved', 'The saved revision is not applied yet. Apply it, then wait for the readback to confirm.')
}

function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return 'Not set'
  }
}

/** A model card of what runs, from the applied target. */
export function cardModel(target: StandaloneModelTarget | null | undefined): DeploymentModel {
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
    configured: Boolean(target?.credentialConfigured)
  }
}

/** Orders answers: a readback counts only while nothing newer, and no write, has been applied. */
export function createAnswerGuard() {
  let issued = 0
  let floor = 0
  let writes = 0
  return {
    read() {
      const id = ++issued
      return () => {
        if (writes || id <= floor) return false
        floor = id
        return true
      }
    },
    write() {
      writes++
      return () => {
        writes--
        floor = ++issued
      }
    }
  }
}
