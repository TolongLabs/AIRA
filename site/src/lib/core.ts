import { accessAnswer, accessList, type AccessAction } from './access-answers.js'

/* The chatbot's own API, served by the core on this origin (docs/trd/site.md#serving-the-site).
 *
 * The server binds to a private loopback or Tailscale address and enforces Host
 * and Origin checks on writes, so calls need no bearer token. */

import { confirmsSave, isConfigAnswer, isUuid } from './model-answers.js'

export type SettingLevel = 'global' | 'type' | 'chat'
export type SourceLevel = SettingLevel | 'default' | 'unset'

export interface Resolved {
  value: unknown
  level: SourceLevel
}

export interface CoreChat {
  deliveryTarget?: string | null
  hasPortrait?: boolean
  settingsRevision?: string
  /** Standalone only: what an activation preview is made against. Settings and status changes move it. */
  activationRevision?: string
  chatId: string
  waId: string
  lastInboundAt?: string | null
  storedLabel: string
  type: 'dm' | 'group'
  label: string
  status: 'pending' | 'active'
  settings: Record<string, Resolved>
}

export interface ToolFooterConfig {
  icon?: string
  labels?: Record<string, string>
}

export interface FooterKindInfo {
  kind: string
  defaultLabel: string
}

export interface CoreCharacter {
  hasPortrait?: boolean
  id: string
  displayName: string
  aliases?: string[]
  source: 'repository' | 'data'
  /** Opaque revision of the pack's bytes. Standalone only. */
  revision?: string
  languages: string[]
  toolFooter?: ToolFooterConfig
}

export interface CoreToolFeature {
  key: string
  tools: { name: string; mode: 'implicit' | 'explicit' | 'both'; commands: string[] }[]
}

export type StandaloneInstallationMode = 'legacy' | 'standalone'
export type StandaloneConfiguration = 'setup_required' | 'configured' | 'invalid' | 'pending_activation'
export type StandaloneChatbot = 'inactive' | 'ready' | 'degraded'
export type StandaloneActivation = 'idle' | 'requested' | 'starting'

/** The verified Hermes route receipt, as reported by authenticated owner health
 *  (docs/trd/system.md#standalone-hermes-transport). Absent until verified. */
export interface StandaloneHermes {
  state: 'connected' | 'disconnected' | 'invalid' | 'unsupported'
  adapterVersion: string | null
  profile: string | null
  verifiedAt: string | null
  /** Present on a typed route only. */
  protocolVersion?: 2
}

export interface StandaloneCapabilities {
  hostOwnerService: boolean
  subscriptionRunner: boolean
  fileBrowser: boolean
  gatewayConnection: boolean
  scheduler: boolean
  /** Absent on older cores; only an explicit true enables the existing Reports control. */
  reportDocuments?: boolean
  inboundMedia?: boolean
  /** Absent on older cores; only explicit true enables Send Web Photos. */
  outboundPhotos?: boolean
  /** Absent on older cores; only explicit true shows Agents. */
  agents?: boolean
}

export type StandaloneControls = Required<
  Pick<StandaloneCapabilities, 'reportDocuments' | 'inboundMedia' | 'outboundPhotos' | 'scheduler' | 'agents'>
>

export interface CoreHealth {
  status: 'ready' | 'starting'
  version: string
  activeTurns: number
  roles: Record<string, { configured: boolean; breakerOpen: boolean }>
  /** Standalone-only readiness shape. Absent on legacy, which keeps the legacy envelope. */
  schemaVersion?: 1
  installationMode?: StandaloneInstallationMode
  configuration?: StandaloneConfiguration
  chatbot?: StandaloneChatbot
  chatbotReason?: string | null
  appliedRevision?: string | null
  /** What stops every ordinary reply although the core answers. */
  repliesBlocked?: 'storage_failing' | 'no_characters' | 'budget_reached' | null
  capabilities?: StandaloneCapabilities
  /** Present only while Agents is on and the attached profile does not offer it. */
  agentsReason?: 'agents_transport_missing'
  hermes?: StandaloneHermes
}

/** One model role as the standalone readback reports it: the full target plus
 *  key presence only. Raw credentials are never returned
 *  (docs/trd/dashboard-state.md#typed-owner-operations). */
export interface StandaloneModelTarget {
  imageInput?: boolean
  provider: string
  model: string
  baseUrl: string
  effort: string
  deepEffort: string
  usdPerMTokIn: number
  usdPerMTokOut: number
  usdPerMTokCached: number
  credentialConfigured: boolean
}

export interface StandaloneModelPair {
  main: StandaloneModelTarget | null
  fallback: StandaloneModelTarget | null
  media?: StandaloneMediaTarget | null
}

export interface StandaloneMediaTarget {
  provider: 'gemini'
  model: string
  credentialConfigured: boolean
}

export type StandaloneMediaInput = Omit<StandaloneMediaTarget, 'credentialConfigured'> & { apiKey?: string | null }

/** The GET/PUT standalone-config envelope and the POST activate readback. */
export interface StandaloneConfigState {
  schemaVersion: 1
  optionalRoles?: ['media']
  supportsImageInput?: boolean
  /** The core serves the status address that never contacts a provider. */
  cachedStatus?: boolean
  configuration: StandaloneConfiguration
  savedRevision: string | null
  appliedRevision: string | null
  activation: StandaloneActivation
  lastFailure: string | null
  saved: StandaloneModelPair | null
  applied: StandaloneModelPair | null
}

/** A model role as the dashboard writes it. `apiKey` is write-only: absent or
 *  empty keeps the saved key, null clears it. A null role disables it. */
export interface StandaloneModelInput {
  imageInput?: boolean
  provider: string
  model: string
  baseUrl: string
  effort: string
  deepEffort: string
  usdPerMTokIn: number
  usdPerMTokOut: number
  usdPerMTokCached: number
  apiKey?: string | null
}

/** Standalone first-run progress (docs/trd/site.md#setup-progress). */
export interface SetupProgress {
  schemaVersion: 1
  state: 'open' | 'complete'
  completedBy: 'owner' | 'existing' | null
  milestones: { model: boolean; whatsapp: boolean; chat: boolean; reply: 'none' | 'generated' | 'sent' }
  next: 'model' | 'whatsapp' | 'chat' | 'reply' | 'confirm' | null
}

/** A truncated or malformed success is a failed read, never a half-filled progress object. */
function setupAnswer(value: unknown): SetupProgress {
  const answer = value as Partial<SetupProgress> | null
  const done = answer?.milestones
  const open = answer?.state === 'open'
  const first = !done?.model
    ? 'model'
    : !done.whatsapp
      ? 'whatsapp'
      : !done.chat
        ? 'chat'
        : done.reply === 'none'
          ? 'reply'
          : 'confirm'
  const valid =
    answer?.schemaVersion === 1 &&
    (open || answer.state === 'complete') &&
    (open ? answer.completedBy === null : ['owner', 'existing'].includes(answer.completedBy!)) &&
    answer.next === (open ? first : null) &&
    typeof done?.model === 'boolean' &&
    typeof done.whatsapp === 'boolean' &&
    typeof done.chat === 'boolean' &&
    ['none', 'generated', 'sent'].includes(done.reply)
  if (!valid) throw new CoreError(502, 'setup_unavailable')
  return answer as SetupProgress
}

/** A stored confirmation is a complete setup. Any other success leaves the confirmation unproven. */
function confirmation(value: unknown): SetupProgress {
  const answer = setupAnswer(value)
  if (answer.state !== 'complete') throw new CoreError(502, 'setup_unavailable')
  return answer
}

/** The chat fields the Overview draws. Anything else is a failed read, never a partly drawn card. */
function chatList(value: unknown): { chats: CoreChat[] } {
  const answer = value as { chats?: unknown } | null
  const valid =
    Array.isArray(answer?.chats) &&
    answer.chats.every((row: Partial<CoreChat> | null) => {
      const text = [row?.chatId, row?.waId, row?.label].every((field) => typeof field === 'string')
      const known = ['dm', 'group'].includes(row!.type!) && ['pending', 'active'].includes(row!.status!)
      return text && known && isTimeOrNone(row!.lastInboundAt)
    })
  if (!valid) throw new CoreError(502, 'invalid_answer')
  return answer as { chats: CoreChat[] }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const oneOf = (value: unknown, allowed: readonly string[]) => typeof value === 'string' && allowed.includes(value)

/** What Chat Settings reads of one setting. `preset` is the core's built-in default, of a key that has one. */
interface SettingRule {
  valid: (value: unknown) => boolean
  preset?: unknown
}

const isFlag = (value: unknown) => typeof value === 'boolean'
const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
const isTexts = (value: unknown) => Array.isArray(value) && value.every(isText)
const flag = (preset: boolean): SettingRule => ({ valid: isFlag, preset })
const count = (preset: number): SettingRule => ({ valid: isNumber, preset })
const isFilled = (value: unknown) => isRecord(value) && Object.keys(value).length > 0
const either = (preset: string, ...values: string[]): SettingRule => ({
  valid: (value) => oneOf(value, values),
  preset
})

/** Every setting Chat Settings reads (docs/trd/data.md#setting-keys). A unit test derives the list from the page. */
export const CHAT_SETTINGS: Record<string, SettingRule> = {
  character: { valid: isText },
  language: { valid: isText, preset: 'auto' },
  freeResponse: flag(false),
  allowedSenders: { valid: (value) => value === 'all' || isTexts(value), preset: 'all' },
  model: { valid: (value) => value === 'inherit' || isFilled(value), preset: 'inherit' },
  replyLength: either('auto', 'auto', 'short', 'default', 'long'),
  expressions: flag(true),
  quietHours: {
    valid: (value) => isRecord(value) && isText(value.start) && isText(value.end) && isText(value.timeZone)
  },
  muted: { valid: (value) => value === false || isFilled(value), preset: false },
  'features.proactive': flag(false),
  'features.memory': flag(true),
  'features.context': flag(true),
  'context.maxMessages': count(40),
  'features.contextChaining': flag(false),
  'context.chainMessages': count(20),
  'memory.pageMessages': count(25),
  'features.reminders': flag(true),
  'features.search': flag(true),
  'features.social': flag(true),
  'features.identify': flag(false),
  'features.photos': flag(true),
  'features.media': flag(true),
  'features.autoEffort': flag(true),
  'features.voice': flag(false),
  'features.lessons': flag(false),
  'features.research': flag(true),
  'report.defaultFormat': either('pdf', 'pdf', 'markdown'),
  'features.reports': flag(true),
  'features.feedback': flag(false),
  'features.toolFooter': flag(true),
  nameCall: flag(false),
  'nameCall.names': { valid: isTexts },
  reactions: flag(false),
  'reactions.chance': count(33),
  'commands.maxPerMessage': count(1),
  'tools.maxPerMessage': count(3),
  'features.agents': flag(false),
  'features.owner': flag(false),
  'features.autofetch': flag(false),
  footerEmoji: { valid: isText }
}

/** Each setting the page reads is there, of its kind and from a level it can have. */
function settingsAnswered(settings: Record<string, unknown>, sources = ['global', 'type', 'chat']): boolean {
  const answered = (entry: unknown, { valid, preset }: SettingRule) => {
    if (!isRecord(entry)) return false
    if (entry.level === 'unset') return preset === undefined && entry.value === undefined
    const levels = preset === undefined ? sources : ['default', ...sources]
    return oneOf(entry.level, levels) && valid(entry.value)
  }
  return (
    Object.entries(CHAT_SETTINGS).every(([key, rule]) => answered(settings[key], rule)) &&
    // The platform switches depend on the installed readers, so they are checked where they are sent.
    Object.entries(settings).every(
      ([key, entry]) => !/^(social|autofetch)\.platforms\./.test(key) || answered(entry, flag(true))
    )
  )
}

/** A Chat Defaults answer that the standalone form can draw: every setting, from a level its scope can have. */
export function defaultsSnapshot<T>(value: T, level: 'global' | 'type'): T {
  const valid =
    isRecord(value) &&
    isText(value.revision) &&
    isRecord(value.values) &&
    isRecord(value.effective) &&
    settingsAnswered(value.effective, level === 'global' ? ['global'] : ['global', 'type'])
  if (!valid) throw new CoreError(502, 'invalid_answer')
  return value
}

type CharacterList = {
  characters: CoreCharacter[]
  faults: { id: string; reason: string }[]
  footerKinds: FooterKindInfo[]
}

/** Chats whose settings the Chat Settings page can draw and write. A pending one carries what activation needs. */
function chatSettingsList(value: unknown): { chats: CoreChat[] } {
  const answer = chatList(value)
  const valid = answer.chats.every(
    (row) =>
      isText(row.storedLabel) &&
      (row.hasPortrait === undefined || typeof row.hasPortrait === 'boolean') &&
      isText(row.settingsRevision) &&
      (row.status === 'pending' ? isText(row.activationRevision) : isTextOrNone(row.activationRevision)) &&
      isRecord(row.settings) &&
      settingsAnswered(row.settings)
  )
  if (!valid) throw new CoreError(502, 'invalid_answer')
  return answer
}

function characterList(value: unknown): CharacterList {
  const answer = value as Partial<CharacterList> | null
  const texts = (list: unknown) => Array.isArray(list) && list.every(isText)
  const rows = (list: unknown, check: (row: Record<string, unknown>) => boolean) =>
    Array.isArray(list) && list.every((row) => isRecord(row) && check(row))
  const valid =
    rows(
      answer?.characters,
      (row) =>
        isText(row.id) &&
        isText(row.displayName) &&
        oneOf(row.source, ['repository', 'data']) &&
        texts(row.languages) &&
        (row.aliases === undefined || texts(row.aliases)) &&
        (row.revision === undefined || isText(row.revision)) &&
        (row.hasPortrait === undefined || typeof row.hasPortrait === 'boolean') &&
        (row.toolFooter === undefined || isRecord(row.toolFooter))
    ) &&
    rows(answer?.faults, (row) => isText(row.id) && isText(row.reason)) &&
    rows(answer?.footerKinds, (row) => isText(row.kind) && isText(row.defaultLabel))
  if (!valid) throw new CoreError(502, 'invalid_answer')
  return answer as CharacterList
}

const isTextOrNone = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || typeof value === 'string'
const isRevision = (value: unknown) => value === null || isUuid(value)
const isTimeOrNone = (value: unknown) =>
  isTextOrNone(value) && (!value || (isDay(value.slice(0, 10)) && !Number.isNaN(Date.parse(value))))
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0
/** A real calendar day: 30 February parses to another one. */
const isDay = (value: unknown): value is string => {
  const day = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value) : undefined
  return day !== undefined && !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value as string)
}

export interface InboundActivity {
  start: string
  today: string
  counts: { day: string; count: number }[]
}

/** What a typed route can negotiate, in this exact order (docs/trd/system.md#standalone-typed-delivery). */
const typedCapabilities = [
  'text',
  'text document',
  'text document receive-image receive-audio receive-video receive-pdf',
  'text document receive-image receive-audio receive-video receive-pdf scheduler'
]
const isCapabilityList = (value: unknown) =>
  Array.isArray(value) && value.every(isName) && typedCapabilities.includes(value.join(' '))
const isName = (value: unknown) => typeof value === 'string' && !value.includes(' ')

const isMatch = (value: unknown, form: RegExp) => typeof value === 'string' && form.test(value)
/** The adapter versions of src/gateway/standalone.ts, which a unit test compares with these. */
export const ADAPTER_VERSIONS = ['hermes-v0.23.2', 'hermes-v0.23.3', 'hermes-v0.23.4']
const receiptFields = ['profile', 'adapterVersion', 'verifiedAt']
/** A connected route has its whole receipt. A typed one adds its protocol, route id and capabilities, all or none. */
const isReceipt = (hermes: Record<string, unknown>) =>
  isMatch(hermes.profile, /^[a-z0-9][a-z0-9_-]{0,63}$/) &&
  oneOf(hermes.adapterVersion, ADAPTER_VERSIONS) &&
  isMatch(hermes.verifiedAt, /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3])(:[0-5]\d){2}(\.\d+)?Z$/) &&
  isTimeOrNone(hermes.verifiedAt) &&
  (hermes.protocolVersion === undefined
    ? hasNoTypedFields(hermes)
    : hermes.protocolVersion === 2 && isUuid(hermes.routeId) && isCapabilityList(hermes.capabilities))
const isNoReceipt = (hermes: Record<string, unknown>) =>
  receiptFields.every((field) => hermes[field] === undefined || hermes[field] === null) &&
  hermes.protocolVersion === undefined &&
  hasNoTypedFields(hermes)
const hasNoTypedFields = (hermes: Record<string, unknown>) =>
  hermes.routeId === undefined && hermes.capabilities === undefined

/** The health fields the standalone views draw. Anything else is a failed read, never a unit shown as down. */
function standaloneHealth(value: unknown): CoreHealth {
  const valid =
    isRecord(value) &&
    oneOf(value.status, ['ready', 'starting']) &&
    isCount(value.activeTurns) &&
    isRecord(value.roles) &&
    ['main', 'fallback', 'judge', 'media'].every((name) => isRecord((value.roles as object)[name as never])) &&
    Object.values(value.roles).every(
      (role) => isRecord(role) && typeof role.configured === 'boolean' && typeof role.breakerOpen === 'boolean'
    ) &&
    value.schemaVersion === 1 &&
    value.installationMode === 'standalone' &&
    oneOf(value.configuration, ['setup_required', 'configured', 'invalid', 'pending_activation']) &&
    isRevision(value.appliedRevision) &&
    oneOf(value.chatbot, ['inactive', 'ready', 'degraded']) &&
    isTextOrNone(value.chatbotReason) &&
    (value.repliesBlocked === null ||
      oneOf(value.repliesBlocked, ['storage_failing', 'no_characters', 'budget_reached'])) &&
    isRecord(value.hermes) &&
    oneOf(value.hermes.state, ['connected', 'disconnected', 'invalid', 'unsupported']) &&
    (value.hermes.state === 'connected' ? isReceipt(value.hermes) : isNoReceipt(value.hermes)) &&
    // Both Agents fields are absent on an older core.
    (value.capabilities === undefined ||
      (isRecord(value.capabilities) && ['undefined', 'boolean'].includes(typeof value.capabilities.agents))) &&
    (value.agentsReason === undefined || value.agentsReason === 'agents_transport_missing')
  if (!valid) throw new CoreError(502, 'invalid_answer')
  return value as unknown as CoreHealth
}

/** The most days the activity calendar draws. */
export const ACTIVITY_DAYS = 91

function inboundActivity(value: unknown): InboundActivity {
  const valid =
    isRecord(value) &&
    isDay(value.start) &&
    isDay(value.today) &&
    // As dashboard-media.ts calculates it: from the Sunday twelve weeks before the week of `today`.
    Date.parse(value.today) - Date.parse(value.start) === (84 + new Date(value.today).getUTCDay()) * 86400000 &&
    Array.isArray(value.counts) &&
    value.counts.every(
      (row) =>
        isRecord(row) &&
        isDay(row.day) &&
        row.day >= (value.start as string) &&
        row.day <= (value.today as string) &&
        isCount(row.count)
    ) &&
    new Set(value.counts.map((row) => row.day)).size === value.counts.length
  if (!valid) throw new CoreError(502, 'invalid_answer')
  return value as unknown as InboundActivity
}

const linkStates = [
  'absent',
  'prepared',
  'awaiting_scan',
  'linked_unapproved',
  'ready',
  'expired',
  'failed',
  'cancelled',
  'unlinked'
] as const
const linkReasons = [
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
] as const

/** The managed WhatsApp runtime's state (docs/trd/whatsapp-runtime.md#owner-routes). */
export interface WhatsAppView {
  schemaVersion: 1
  state: (typeof linkStates)[number]
  reason: (typeof linkReasons)[number] | null
  generation: number
  attemptId: string | null
  expiresAt: string | null
  online: boolean
  account: string | null
  /** `expiresAt` on this page's steady clock. The page adds it; the core does not send it. */
  deadline: number | null
  /** When the request for this answer started, on the same clock. The page adds it too. */
  sentAt: number
}

/** The drawn pairing code. It stays in memory only: never stored, logged or worded into an error. */
export interface WhatsAppCode {
  size: number
  modules: string
  expiresAt: string
  deadline: number
}

/** A full ISO 8601 instant in UTC on a real calendar day, as the core writes it. */
const isInstant = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) &&
  isDay(value.slice(0, 10)) &&
  !Number.isNaN(Date.parse(value))

/** The answers' own fields. Anything else makes it another answer than the one the page knows. */
const viewFields = ['schemaVersion', 'state', 'reason', 'generation', 'attemptId', 'expiresAt', 'online', 'account']
const codeFields = ['size', 'modules', 'expiresAt']
const onlyFields = (value: Record<string, unknown>, fields: string[]) =>
  Object.keys(value).every((key) => fields.includes(key))

/** When a request started on the steady clock, and the `Date` header of its answer. */
interface Sent {
  at: number
  date: string | null
}

/** A server time on the steady clock, counted from the start of the request so that a slow answer adds nothing. */
function deadlineOf(expiresAt: string, sent: Sent): number {
  const served = Date.parse(sent.date ?? '')
  // The header has whole seconds, so one is held back. Without it only the browser's clock is left.
  return Number.isNaN(served)
    ? performance.now() + Date.parse(expiresAt) - Date.now()
    : sent.at + Date.parse(expiresAt) - served - 1000
}

/** A malformed, truncated or inconsistent answer is a failed read, never a state. */
function whatsAppView(value: unknown, sent: Sent): WhatsAppView {
  const invalid = () => new CoreError(502, 'invalid_answer')
  if (!isRecord(value)) throw invalid()
  const { state, reason, generation, attemptId, expiresAt, online, account } = value
  const linked = state === 'linked_unapproved' || state === 'ready'
  const ended = oneOf(state, ['expired', 'failed', 'cancelled', 'unlinked'])
  const valid =
    onlyFields(value, viewFields) &&
    value.schemaVersion === 1 &&
    oneOf(state, linkStates) &&
    (reason === null ? !ended : ended && oneOf(reason, linkReasons)) &&
    // Its successor has to be a number of its own, for the next action to be checked against.
    Number.isSafeInteger((generation as number) + 1) &&
    Number.isSafeInteger(generation) &&
    (generation as number) >= 0 &&
    (attemptId === null || (typeof attemptId === 'string' && attemptId !== '')) &&
    (state === 'awaiting_scan' ? isInstant(expiresAt) : expiresAt === null) &&
    (attemptId === null || !(state === 'absent' || state === 'prepared')) &&
    (linked ? typeof account === 'string' && /^[0-9]{5,20}$/.test(account) : account === null) &&
    (attemptId !== null || !(linked || state === 'awaiting_scan' || (ended && state !== 'unlinked'))) &&
    typeof online === 'boolean' &&
    (!online || state === 'ready')
  if (!valid) throw invalid()
  const deadline = isInstant(expiresAt) ? deadlineOf(expiresAt, sent) : null
  return { ...(value as unknown as WhatsAppView), deadline, sentAt: sent.at }
}

/** An action's answer also has to fit what was asked. */
const answering = (fits: (view: WhatsAppView) => boolean) => (value: unknown, sent: Sent) => {
  const view = whatsAppView(value, sent)
  if (!fits(view)) throw new CoreError(502, 'invalid_answer')
  return view
}

/** One owner action. It is never sent again after a sign-in. */
const ownerAction = (action: string, body: unknown, fits: (view: WhatsAppView) => boolean) =>
  dated(answering(fits), '/api/whatsapp/' + action, body, true)

function whatsAppCode(value: unknown, sent: Sent): WhatsAppCode {
  const size = isRecord(value) ? (value.size as number) : 0
  const valid =
    isRecord(value) &&
    onlyFields(value, codeFields) &&
    Number.isInteger(size) &&
    size >= 21 &&
    size <= 177 &&
    (size - 17) % 4 === 0 &&
    typeof value.modules === 'string' &&
    value.modules.length === size * size &&
    /^[01]+$/.test(value.modules) &&
    isInstant(value.expiresAt)
  if (!valid) throw new CoreError(502, 'invalid_answer')
  const code = value as unknown as WhatsAppCode
  return { ...code, deadline: deadlineOf(code.expiresAt, sent) }
}

export interface CoreConfigStatus {
  appliedRevision: string | null
  currentRevision: string | null
  status: 'current' | 'pending_restart' | 'invalid' | 'inaccessible' | 'memory_only'
  checkedAt: string
  appliedAt: string
}

export type SocialCapabilityKey = 'features.social' | 'features.autofetch'

export interface CoreToolCatalog {
  features: CoreToolFeature[]
  socialCapabilities?: Record<
    SocialCapabilityKey,
    { id: string; name: string; operations: ('text' | 'preview' | 'photos' | 'video')[] }[]
  >
}

/** A refusal from the core, with its reason code. The body never holds message text. */
export class CoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly requestId?: string,
    /** The core had verified completion before it failed to read its setup record. */
    readonly completed?: boolean,
    /** False when `code` is this page's own stand-in for an answer that named none. */
    readonly coded = false
  ) {
    super(code)
  }
}

/** `once` marks a request that a 401 must not send again (dashboard/credential.ts). `answerWithin` is in milliseconds. */
type CoreInit = RequestInit & { once?: boolean; answerWithin?: number }
type CoreTransport = (path: string, init: CoreInit) => Promise<Response>
let transport: CoreTransport = (path, init) => fetch(path, timed(init))

/** Called for each sending: a request that waited for a sign-in has its whole time again. */
export function timed({ answerWithin, ...init }: CoreInit): CoreInit {
  return answerWithin === undefined ? init : { ...init, signal: AbortSignal.timeout(answerWithin) }
}

export function useCoreTransport(next: CoreTransport) {
  transport = next
}

/** Only a 400 to 499 answer with the server's own error code says that nothing was written. */
export const isRefusal = ({ status, coded }: { status?: number; coded: boolean }) =>
  coded && status !== undefined && status >= 400 && status < 500

/** The failure of an answer that is not a success. Its code is the server's own only when it sent a nonblank one. */
export function answerFailure(res: Response, body: { error?: unknown; completed?: boolean } | null): CoreError {
  const code = typeof body?.error === 'string' && body.error.trim() !== '' ? body.error : undefined
  return new CoreError(
    res.status,
    code ?? `http_${res.status}`,
    res.headers.get('x-request-id') ?? undefined,
    body?.completed === true,
    code !== undefined
  )
}

async function call<T>(path: string, init: CoreInit = {}, seen?: (headers: Headers) => void): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('accept', 'application/json')
  const res = await transport(path, { ...init, headers })
  const body = (await res.json().catch(() => ({}))) as { error?: string; completed?: boolean } | null
  if (!res.ok) throw answerFailure(res, body)
  seen?.(res.headers)
  return body as T
}

/** A standalone write that failed: only a coded refusal says that nothing was written. */
function unconfirmedUnlessRefused(error: unknown): never {
  if (error instanceof CoreError && isRefusal(error)) throw error
  throw new CoreError(502, 'unconfirmed_write')
}

/** A read, or a write that `confirms` must recognise as its own. */
function configAnswer(value: unknown, confirms: (state: StandaloneConfigState) => boolean = () => true) {
  if (!isConfigAnswer(value) || !confirms(value as StandaloneConfigState)) throw new CoreError(502, 'invalid_answer')
  return value as StandaloneConfigState
}

function put<T>(path: string, body: unknown, init?: CoreInit): Promise<T> {
  return call<T>(path, {
    ...init,
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
}

function post<T>(path: string, body: unknown, init?: CoreInit, seen?: (headers: Headers) => void): Promise<T> {
  const headers = { 'content-type': 'application/json' }
  return call<T>(path, { ...init, method: 'POST', headers, body: JSON.stringify(body) }, seen)
}

/** A request that is never answered is a lost one: it must not hold back the reads for ever. */
const ANSWER_MS = 15_000
/** Longer than an activation may take (docs/trd/access-requests.md#activation). */
const DECIDE_MS = 45_000

/** A pairing answer checked together with when it was asked for and served. A body makes the request a POST. */
async function dated<T>(
  check: (value: unknown, sent: Sent) => T,
  path: string,
  body?: unknown,
  once?: boolean
): Promise<T> {
  const sent: Sent = { at: performance.now(), date: null }
  const seen = (headers: Headers) => (sent.date = headers.get('date'))
  const limit = { answerWithin: ANSWER_MS }
  const answer =
    body === undefined
      ? call<unknown>(path, limit, seen)
      : post<unknown>(path, body, { ...limit, ...(once ? { once } : {}) }, seen)
  return check(await answer, sent)
}

function checked<T>(value: T | undefined): T {
  if (value === undefined) throw new CoreError(502, 'invalid_answer')
  return value
}

export type AgentChange = 'allow' | 'remove' | 'disconnect' | 'clear_conflict' | 'decline' | 'block' | 'unblock'
export interface AgentPerson {
  subjectId: string
  name: string
  allowed: boolean
  connections: number
  machines: number
  apps: number
  lastUsedAt: string | null
  conflicted: boolean
  request: { state: 'pending' | 'blocked'; at: string } | null
}
export interface AgentDashboard {
  status: {
    listener: boolean
    publicUrl: string
    capabilities: Record<'send' | 'groups' | 'mentions' | 'resolveLid', boolean> | null
    adapterSeenAt: string | null
    packsMissingLines: string[]
  }
  people: AgentPerson[]
}
const requestListeners = new Set<(count: number) => void>()
/** Reports how many people wait for agent access whenever that list is read, so the tab can show it. */
export function onAgentRequests(listener: (count: number) => void) {
  requestListeners.add(listener)
  return () => void requestListeners.delete(listener)
}
let started = 0
let latest = 0
/** A slow read can finish after a newer decision. Its count is then old. */
async function announceRequests(work: () => Promise<AgentDashboard>) {
  const order = ++started
  const data = await work()
  if (order < latest) return data
  latest = order
  const count = data.people.filter((p) => p.request?.state === 'pending').length
  for (const listener of requestListeners) listener(count)
  return data
}
export const core = {
  agents: () => announceRequests(() => call<AgentDashboard>('/api/agents')),
  changeAgentPerson: (id: string, change: AgentChange, requestedAt?: string) =>
    announceRequests(() =>
      put<AgentDashboard>('/api/agents/people/' + encodeURIComponent(id), { change, requestedAt })
    ),
  health: () => call<CoreHealth>('/api/health'),
  senders: (id: string) =>
    call<{ senders: { id: string; label: string | null }[] }>('/api/chats/' + encodeURIComponent(id) + '/senders'),
  activity: () => call<InboundActivity>('/api/activity'),
  checkedActivity: () => call<unknown>('/api/activity').then(inboundActivity),
  checkedHealth: () => call<unknown>('/api/health').then(standaloneHealth),
  profileImage: (kind: 'chats' | 'characters', id: string) =>
    call<{ image: string | null }>(`/api/${kind}/${encodeURIComponent(id)}/profile-image`),
  saveImage: (kind: 'chats' | 'characters', id: string, image: string, mime: string) =>
    put<{ saved: boolean }>(`/api/${kind}/${encodeURIComponent(id)}/profile-image`, { image, mime }),
  tools: () => call<CoreToolCatalog>('/api/tools'),
  chats: () => call<{ chats: CoreChat[] }>('/api/chats'),
  checkedChats: () => call<unknown>('/api/chats').then(chatList),
  settingsChats: () => call<unknown>('/api/chats').then(chatSettingsList),
  checkedCharacters: () => call<unknown>('/api/characters').then(characterList),
  characters: () =>
    call<{ characters: CoreCharacter[]; faults: { id: string; reason: string }[]; footerKinds: FooterKindInfo[] }>(
      '/api/characters'
    ),
  /** Silent chat requests of the managed runtime (docs/trd/access-requests.md#owner-decisions). */
  access: () => call<unknown>('/api/access').then((value) => checked(accessList(value))),
  decideAccess: async (id: string, action: AccessAction, body: Record<string, string>) => {
    // A timer of its own: an answer that never comes is an unknown result.
    const limit = new AbortController()
    const timer = setTimeout(() => limit.abort(), DECIDE_MS)
    const path = `/api/access/${encodeURIComponent(id)}/${action}`
    try {
      const value = await post<unknown>(path, body, { once: true, signal: limit.signal })
      return checked(accessAnswer(action, value))
    } finally {
      clearTimeout(timer)
    }
  },
  setStatus: (chatId: string, status: CoreChat['status']) =>
    put<{ changed: boolean }>(`/api/chats/${encodeURIComponent(chatId)}/status`, { status }),
  /** As `setStatus`, for a standalone page, under the rule of `confirmSetting`. */
  confirmStatus: async (chatId: string, status: CoreChat['status']) => {
    const path = `/api/chats/${encodeURIComponent(chatId)}/status`
    const answer = await put<unknown>(path, { status }).catch(unconfirmedUnlessRefused)
    const receipt = isRecord(answer) && answer.chatId === chatId && answer.status === status
    if (!receipt || typeof answer.changed !== 'boolean') throw new CoreError(502, 'unconfirmed_write')
    return { changed: answer.changed }
  },
  /** Binds the previewed character and turns replies on in one write. */
  activateChat: async (
    chatId: string,
    choice: { character: string; characterRevision: string; expectedRevision: string }
  ) => {
    const path = `/api/chats/${encodeURIComponent(chatId)}/status`
    const answer = await put<unknown>(path, { status: 'active', ...choice })
    // Anything but the receipt for this chat leaves the result unknown.
    const receipt = isRecord(answer) && answer.chatId === chatId && answer.status === 'active'
    if (!receipt || typeof answer.changed !== 'boolean') throw new CoreError(502, 'invalid_answer')
  },
  setLabel: (chatId: string, label: string) =>
    put<{ changed: boolean }>('/api/chats/' + encodeURIComponent(chatId) + '/label', { label }),
  /** `value: null` clears the row at that level, so the level above applies again. */
  setSetting: (level: SettingLevel, scope: string, key: string, value: unknown, expectedRevision?: string) =>
    put<{ changed: boolean }>('/api/settings', { level, scope, key, value, expectedRevision }),
  /** As `setSetting`, for a standalone page: only a coded refusal refuses the write, and only a receipt that holds it
   *  confirms it. Anything else leaves it unconfirmed. `characterRevision` is the reviewed pack of a character. */
  confirmSetting: async (
    level: SettingLevel,
    scope: string,
    key: string,
    value: unknown,
    expectedRevision?: string,
    characterRevision?: string
  ) => {
    const body = { level, scope, key, value, expectedRevision, characterRevision }
    const answer = await put<unknown>('/api/settings', body).catch(unconfirmedUnlessRefused)
    const receipt = isRecord(answer) && answer.level === level && answer.scope === scope && answer.key === key
    // The server echoes the parsed value, so the same JSON is the same value.
    if (!receipt || typeof answer.changed !== 'boolean' || JSON.stringify(answer.value) !== JSON.stringify(value))
      throw new CoreError(502, 'unconfirmed_write')
    return { changed: answer.changed }
  },
  /** `null` removes an icon or label key so the code default applies again. */
  setFooter: (
    id: string,
    patch: { icon?: string | null; labels?: Record<string, string | null> },
    expectedRevision?: string
  ) =>
    put<{ id: string; revision?: string; toolFooter: ToolFooterConfig; changed: boolean }>(
      `/api/characters/${encodeURIComponent(id)}/footer`,
      expectedRevision === undefined ? patch : { ...patch, expectedRevision }
    ),
  /** One pack's footer with its opaque revision for the owner preview flow. */
  getFooter: (id: string) =>
    call<{ id: string; revision: string; toolFooter: ToolFooterConfig }>(
      `/api/characters/${encodeURIComponent(id)}/footer`
    ),
  /** Deployment activation readback: opaque revisions and status only, no values or paths. */
  config: () => call<CoreConfigStatus>('/api/config'),
  /** Standalone first-run progress. Confirm records that the owner saw the reply on WhatsApp. */
  setup: () => call<unknown>('/api/setup').then(setupAnswer),
  confirmSetup: () => post<unknown>('/api/setup/confirm', {}).then(confirmation),
  /** Managed WhatsApp runtime. Each action names the generation or attempt the owner saw. */
  whatsapp: () => dated(whatsAppView, '/api/whatsapp'),
  pairWhatsApp: (expectedGeneration: number) =>
    ownerAction(
      'pair',
      { expectedGeneration },
      (view) => view.state === 'awaiting_scan' && view.generation === expectedGeneration + 1
    ),
  /** A POST, so that no cache, prefetch or history entry holds the code. */
  whatsAppCode: (attemptId: string) => dated(whatsAppCode, '/api/whatsapp/code', { attemptId }, true),
  cancelWhatsApp: (attemptId: string) =>
    ownerAction(
      'cancel',
      { attemptId },
      (view) => view.attemptId !== attemptId || !['awaiting_scan', 'linked_unapproved'].includes(view.state)
    ),
  /** `account` is the number the owner saw. It is checked against the answer and not sent. */
  confirmWhatsApp: (attemptId: string, account: string) =>
    ownerAction(
      'confirm',
      { attemptId },
      (view) => view.state === 'ready' && view.attemptId === attemptId && view.account === account
    ),
  unlinkWhatsApp: (expectedGeneration: number) =>
    ownerAction('unlink', { expectedGeneration }, ({ state, generation }) =>
      state === 'absent'
        ? generation === expectedGeneration
        : state === 'unlinked' && generation === expectedGeneration + 1
    ),
  /** Standalone model revisions: sanitized saved/applied pairs, revision ids and activation status. */
  standaloneConfig: () => call<unknown>('/api/standalone-config').then((value) => configAnswer(value)),
  /** Save a standalone model revision. The reply is the readback, not proof of activation. */
  saveStandaloneConfig: (
    body: {
      expectedRevision: string | null
      main: StandaloneModelInput | null
      fallback: StandaloneModelInput | null
      media?: StandaloneMediaInput | null
    },
    signal?: AbortSignal
  ) =>
    put<unknown>('/api/standalone-config', body, { signal, once: true }).then((value) =>
      configAnswer(
        value,
        (state) =>
          state.configuration !== 'invalid' &&
          state.savedRevision !== null &&
          state.savedRevision !== body.expectedRevision &&
          state.savedRevision !== state.appliedRevision &&
          state.activation === 'idle' &&
          confirmsSave(body, state)
      )
    ),
  /** Request activation of the saved revision. 202 means accepted, not applied: poll the readback. */
  activateStandaloneConfig: (expectedRevision: string | null, signal?: AbortSignal) =>
    post<unknown>('/api/standalone-config/activate', { expectedRevision }, { signal, once: true }).then((value) =>
      configAnswer(
        value,
        (state) =>
          state.configuration !== 'invalid' &&
          state.savedRevision === expectedRevision &&
          (state.activation !== 'idle' || state.appliedRevision === expectedRevision)
      )
    ),
  /** Without `refresh` this address only reads the last check, so no core takes it for a live one. */
  modelStatus: (refresh: boolean) =>
    refresh ? call<unknown>('/api/model-status?refresh=1', { once: true }) : call<unknown>('/api/model-status/cached')
}

/** An activation refusal, worded about the past so that it stays true whatever a later read shows. */
export function activationReason(error: CoreError): string {
  const words: Record<string, string> = {
    unknown_character: 'That character was not loaded.',
    unverifiable_character: 'That character’s files could not be read in full, so this attempt activated nothing.',
    stale_character: 'That character had changed since you previewed it.',
    chat_not_pending: 'Another session had already turned replies on.',
    stale_revision: 'This chat had changed since the preview.',
    pack_lines_missing: 'That character had no agent lines. Add them in Character Studio or choose one that has them.'
  }
  const message = words[error.code]
  if (!message) return reasonText(error)
  return error.requestId ? message + ' Reference ' + error.requestId : message
}

/** A reason code in plain words, for a toast. */
export function reasonText(error: unknown): string {
  if (!(error instanceof CoreError)) return 'The core did not answer.'
  const words: Record<string, string> = {
    stale_revision: 'Settings changed in another session. Reload to compare before saving again.',
    revision_required: 'This form needs a fresh revision. Reload to compare before saving again.',
    pack_lines_missing: 'Add agent lines in Character Studio or choose a character that has them.',
    stale_request: 'This request has changed. Refresh the list and decide again.',
    identity_conflict: 'WhatsApp ties this chat to another person. Clear that conflict first.',
    unknown_person: 'This person is no longer available. Refresh the list.',
    invalid_setting: 'That value is not allowed for this setting.',
    unknown_character: 'That character is not loaded.',
    chat_not_pending: 'Replies are already on for this chat.',
    stale_character: 'That character changed since you chose it. Reload and choose it again.',
    unverifiable_character: 'That character’s files could not be read in full, so nothing was changed.',
    missing_character: 'An active chat requires a loaded character.',
    invalid_character_id: 'That character id is not valid.',
    invalid_chat_id: 'That chat id is not valid.',
    pack_read_only: 'Built-in repository packs cannot be edited here.',
    pack_unparseable: 'The pack’s card.yml could not be parsed or validated.',
    invalid_footer: 'Footer icon must be one emoji; labels must be 1 to 40 chars without _ * ~ ` < > or line breaks.',
    unknown_footer_kind: 'That footer kind is not known by this core.',
    invalid_body: 'The request body was not valid.',
    not_found: 'That item no longer exists.',
    invalid_answer: 'The core sent an answer this page could not read.',
    unconfirmed_write: 'The save result is not confirmed. Check the value once the page has read it again.',
    internal: 'The core hit an internal error while saving. Reload to check the current value.',
    origin_refused: 'This page is not on the core’s own address.',
    http_403: 'The core refused this address.',
    host_refused: 'Open the site by its IP address, not a name.',
    model_config_invalid: 'That model setup is not valid. Check the fields and save again.',
    activation_in_progress: 'An activation is already running. Wait for the readback to settle.',
    capability_unavailable: 'Not available on this installation.',
    setup_unavailable: 'Setup progress cannot be read on this installation.',
    setup_incomplete: 'Finish the earlier setup steps first.',
    stale_generation: 'The WhatsApp connection changed in another session.',
    pairing_in_progress: 'Linking is already under way or an account is linked.',
    runtime_absent: 'The WhatsApp runtime is not reporting. Check it on the host, then try again.',
    code_pending: 'The code is not ready yet.',
    code_expired: 'That code has expired.',
    not_linked: 'No account is waiting for confirmation.',
    hermes_route_active: 'A Hermes profile is attached. Disconnect it first.',
    whatsapp_unavailable: 'The private WhatsApp state is damaged or was replaced. AIRA changed no file.'
  }
  const message = words[error.code] ?? `The core refused it (${error.code}).`
  return error.requestId ? message + ' Reference ' + error.requestId : message
}
