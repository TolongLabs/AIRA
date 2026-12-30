import type { CoreCharacter, CoreChat, Resolved, StandaloneControls, StandaloneInstallationMode } from './core.js'

export interface ChatFeatureDefinition {
  key: string
  label: string
  hint: string
}

/** The refusals of an activation. Each needs a fresh read and a new choice. A unit test holds this to the server's. */
export const ACTIVATION_REFUSAL_CODES: readonly string[] = [
  'unknown_character',
  'unverifiable_character',
  'stale_character',
  'chat_not_pending',
  'stale_revision',
  'pack_lines_missing'
]

export const STARTER_ID = 'example'

/** The bundled starter pack. An uploaded pack with the same id is an ordinary pack. */
const isStarter = (pack: CoreCharacter) => pack.id === STARTER_ID && pack.source === 'repository'

/** The personas a picker offers (docs/trd/site.md#starter-selection). Standalone always offers the starter, last.
 *  A host hides it unless it is the current value. */
export function personaChoices(
  characters: readonly CoreCharacter[],
  current?: string | null,
  installation: StandaloneInstallationMode = 'legacy'
): CoreCharacter[] {
  if (installation === 'standalone')
    return [...characters.filter((c) => !isStarter(c)), ...characters.filter(isStarter)]
  return characters.filter((c) => !isStarter(c) || c.id === current)
}

/** The option a long list keeps in view: the standalone starter. */
export const pinnedStarter = (pack: CoreCharacter, installation: StandaloneInstallationMode) =>
  installation === 'standalone' && isStarter(pack)

/** The option text of one persona. The pack's own name does not change. */
export function personaLabel(pack: CoreCharacter, installation: StandaloneInstallationMode): string {
  return pinnedStarter(pack, installation) ? `${pack.displayName} · starter` : pack.displayName
}

/** Settings edited elsewhere or managed by commands, never cleared from the Chats tab. */
export const READ_ONLY_SETTINGS = new Set(['allowedSenders', 'muted', 'model'])

/** Feature toggle definitions shown in the Chats -> Features tab. */
export const CHAT_FEATURE_DEFINITIONS: readonly ChatFeatureDefinition[] = [
  { key: 'features.reminders', label: 'Reminders', hint: 'Off: /remind and set-reminder tools are not offered.' },
  { key: 'features.search', label: 'Web search', hint: 'Off: no search or page reading.' },
  { key: 'features.social', label: 'Social posts', hint: 'Off: links to posts are not read.' },
  {
    key: 'features.photos',
    label: 'Send Web Photos',
    hint: 'Allow sending web photos in replies or on request. Separate from inbound image identification and post media.'
  },
  { key: 'features.media', label: 'Media watching', hint: 'Off: pictures, audio and video are not read.' },
  {
    key: 'features.autoEffort',
    label: 'Automatic effort',
    hint: 'Off: every reply uses the effort set at onboarding. On: effort follows each message, on the fallback too.'
  },
  { key: 'features.feedback', label: 'Feedback', hint: 'Allow feedback reports from this chat.' },
  { key: 'features.identify', label: 'Image identification', hint: 'Allow the identification tool in this chat.' },
  { key: 'features.research', label: 'Research', hint: 'Allow research jobs from this chat.' },
  { key: 'features.reports', label: 'Reports', hint: 'Off: /doc is not offered.' },
  { key: 'features.proactive', label: 'Messages first', hint: 'Off: replies only when written to.' },
  { key: 'features.voice', label: 'Voice notes', hint: 'Off: replies are text.' },
  {
    key: 'features.autofetch',
    label: 'Post media',
    hint: "Send a linked post's own photos or video to this chat."
  },
  {
    key: 'features.agents',
    label: 'Agents',
    hint: 'Allow shared session updates and /dev here. Each person still needs access.'
  },
  { key: 'features.lessons', label: 'Lessons', hint: 'Off: songs, words and the library are not offered.' },
  {
    key: 'features.owner',
    label: 'Owner tools',
    hint: "Markets. For the owner's own chats."
  }
]

// Standalone enables text features and explicitly negotiated portable operations.
export const standaloneChatFeature = (key: string, controls: StandaloneControls) =>
  ['features.search', 'features.social', 'features.autoEffort'].includes(key) ||
  (key === 'features.reports' && controls.reportDocuments) ||
  (key === 'features.media' && controls.inboundMedia) ||
  (key === 'features.photos' && controls.outboundPhotos) ||
  (key === 'features.reminders' && controls.scheduler)

/** Presentation and validation helpers for one chat's resolved settings row. */
export class ChatSettingsViewModel {
  constructor(
    readonly chat: CoreChat,
    readonly characters: readonly CoreCharacter[]
  ) {}

  get storedLabel(): string {
    return this.chat.storedLabel
  }

  get displayLabel(): string {
    return this.chat.label || this.chat.waId
  }

  get labelPlaceholder(): string {
    return this.chat.label || 'Add a label'
  }

  isLabelDirty(draft: string): boolean {
    return draft.trim() !== this.chat.storedLabel
  }

  get effectiveCharacterId(): string | undefined {
    const value = this.chat.settings['character']?.value
    return typeof value === 'string' && value !== '' ? value : undefined
  }

  get boundPack(): CoreCharacter | undefined {
    const id = this.effectiveCharacterId
    return id === undefined ? undefined : this.characters.find((character) => character.id === id)
  }

  canToggleReplies(busy: boolean): boolean {
    if (busy) return false
    if (this.chat.status === 'active') return true
    return this.boundPack !== undefined
  }

  isReadOnlySetting(key: string): boolean {
    return READ_ONLY_SETTINGS.has(key)
  }

  canClearSetting(key: string): boolean {
    if (this.isReadOnlySetting(key)) return false
    return this.chat.settings[key]?.level === 'chat'
  }

  wakeNames(): string[] {
    const custom = this.chat.settings['nameCall.names']?.value
    const customList = Array.isArray(custom)
      ? this.dedupeNames(custom.filter((item): item is string => typeof item === 'string'))
      : []
    if (customList.length > 0) return customList
    const pack = this.boundPack
    if (!pack) return []
    return this.dedupeNames([pack.displayName, ...(pack.aliases ?? [])])
  }

  private dedupeNames(candidates: readonly string[]): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const candidate of candidates) {
      const trimmed = candidate.trim()
      if (trimmed === '') continue
      const key = trimmed.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(trimmed)
    }
    return out
  }

  settingValue<T>(key: string, fallback: T): T {
    const resolved: Resolved | undefined = this.chat.settings[key]
    return resolved && resolved.value !== undefined ? (resolved.value as T) : fallback
  }
}
