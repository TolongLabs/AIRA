import { z } from 'zod'
import { AccessError, assertMayActivate } from '../access/managed.js'
import { activationRevision } from '../character/revision.js'
import { writeUnavailableLine } from '../character/unavailable.js'
import { setChatLabel, setChatStatus } from '../settings/chats.js'
import { definitionFor } from '../settings/keys.js'
import { SettingError, scopeSnapshot, setSetting, unsetSetting } from '../settings/settings.js'
import { ChatBindingPolicy } from './binding-policy.js'
import { activateWithCharacter } from './chat-activation.js'
import { CharacterFooterWriter } from './footer-writer.js'
import type { RouteResult, SiteApiDeps } from './routes.js'
import { StudioPackError, updateStudioFooter } from './studio-packs.js'

// The site API's write routes (docs/trd/site.md#write-routes). Each write is one transaction with a change record.

const CHAT_STATUS = /^\/api\/chats\/([^/]+)\/status$/
const CHAT_LABEL = /^\/api\/chats\/([^/]+)\/label$/
const CHARACTER_FOOTER = /^\/api\/characters\/([^/]+)\/footer$/
const revision = z.string().regex(/^[0-9a-f]{64}$/)
// The character choice is all three fields or none, and only an activation takes it.
const hostStatusBody = z.strictObject({ status: z.enum(['active', 'pending']) })
const statusBody = hostStatusBody
  .extend({
    character: z.string().min(1).max(100).optional(),
    characterRevision: z.string().min(1).max(128).optional(),
    expectedRevision: revision.optional()
  })
  .refine(({ status, character, characterRevision, expectedRevision }) => {
    const given = [character, characterRevision, expectedRevision].filter((field) => field !== undefined).length
    return given === 0 || (given === 3 && status === 'active')
  })
const labelBody = z.strictObject({ label: z.string().trim().max(120) })
const SETTINGS = '/api/settings'
const settingBody = z.strictObject({
  level: z.enum(['global', 'type', 'chat']),
  scope: z.string().max(200),
  key: z.string().min(1).max(100),
  // null clears the row and restores inheritance.
  expectedRevision: revision.optional(),
  value: z.unknown()
})
// Only a standalone installation takes the reviewed pack revision, and only with the character it is the revision of.
const standaloneSettingBody = settingBody
  .extend({ characterRevision: z.string().min(1).max(128).optional() })
  .refine(
    ({ key, value, characterRevision }) =>
      characterRevision === undefined || (key === 'character' && typeof value === 'string')
  )

/** The actor named in `setting_change` for a change made through the site. */
export const SITE_ACTOR = 'site'

export function isWriteRoute(pathname: string): boolean {
  return (
    CHAT_STATUS.test(pathname) || CHAT_LABEL.test(pathname) || pathname === SETTINGS || CHARACTER_FOOTER.test(pathname)
  )
}

/** `Host` must be an IP address or localhost with a port, so a rebound name cannot reach the API. */
export function hostAllowed(host: string | undefined): boolean {
  if (host === undefined) return false
  return /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-fA-F:]+\]):\d{1,5}$/.test(host)
}

/** A request with `Origin` is accepted from the API's own origin or a listed one. A request from a server sends none. */
export function originAllowed(origin: string | undefined, allowed: readonly string[], host?: string): boolean {
  if (origin === undefined) return true
  if (host !== undefined && origin === `http://${host}`) return true
  return allowed.some((entry) => new URL(entry).origin === origin)
}

function chatExists(deps: SiteApiDeps, chatId: string): boolean {
  return deps.storage.read((db) => db.prepare('SELECT 1 FROM chat WHERE chat_id = ?').get(chatId) !== undefined)
}

class MissingAgentLines extends Error {}

function writeSetting(deps: SiteApiDeps, body: unknown): RouteResult {
  const schema: z.ZodType<z.infer<typeof standaloneSettingBody>> =
    deps.installationMode === 'standalone' ? standaloneSettingBody : settingBody
  const parsed = schema.safeParse(body)
  if (!parsed.success || !('value' in (body as object))) return { status: 400, body: { error: 'invalid_body' } }
  const { level, scope, key, value, characterRevision } = parsed.data
  if (!definitionFor(key)) return { status: 400, body: { error: 'invalid_setting' } }
  if (level === 'chat' && !chatExists(deps, scope)) return { status: 404, body: { error: 'not_found' } }
  if (key === 'character' && value !== null && !(typeof value === 'string' && deps.packs().packs.has(value))) {
    return { status: 400, body: { error: 'unknown_character' } }
  }
  if (key === 'character' && value === null && !new ChatBindingPolicy(deps).canClearCharacter(level, scope)) {
    return { status: 400, body: { error: 'missing_character' } }
  }
  let changed: boolean
  try {
    const result = deps.storage.tx((db) => {
      if (parsed.data.expectedRevision && scopeSnapshot(db, level, scope).revision !== parsed.data.expectedRevision)
        return 'stale_revision' as const
      if (characterRevision !== undefined) {
        const pack = deps.packs().packs.get(value as string)
        const current = pack && activationRevision(pack)
        if (current === undefined) return 'unverifiable_character' as const
        if (current !== characterRevision) return 'stale_character' as const
      }
      const checkLines = () => {
        if (
          (key === 'character' || key === 'features.agents') &&
          !new ChatBindingPolicy(deps).canUseAgents(db, level, scope, key)
        )
          throw new MissingAgentLines()
      }
      if (value === null) {
        const cleared = unsetSetting(deps.storage, { level, scope, key, actor: SITE_ACTOR }, deps.now)
        if (cleared) checkLines()
        return cleared
      }
      const current = db
        .prepare('SELECT value FROM setting WHERE level=? AND scope=? AND key=?')
        .pluck()
        .get(level, scope, key)
      if (current === JSON.stringify(value)) return false
      setSetting(deps.storage, { level, scope, key, value, actor: SITE_ACTOR }, deps.now)
      checkLines()
      return true
    })
    if (typeof result === 'string') return { status: 409, body: { error: result } }
    changed = result
  } catch (error) {
    if (error instanceof MissingAgentLines) return { status: 400, body: { error: 'pack_lines_missing' } }
    if (error instanceof SettingError) return { status: 400, body: { error: 'invalid_setting' } }
    throw error
  }
  if (!changed) return { status: 200, body: { level, scope, key, value, changed: false } }
  if (level === 'global' && key === 'character' && typeof value === 'string') {
    const pack = deps.packs().packs.get(value)
    if (pack) writeUnavailableLine(deps.paths.root, pack)
  }
  deps.onWrite?.()
  return { status: 200, body: { level, scope, key, value, changed: true } }
}

function parseChatWrite<T>(
  deps: SiteApiDeps,
  method: string,
  rawChatId: string,
  body: unknown,
  schema: z.ZodType<T>
): { ok: true; chatId: string; data: T } | { ok: false; result: RouteResult } {
  if (method !== 'PUT') return { ok: false, result: { status: 405, body: { error: 'method_not_allowed' } } }
  let chatId: string
  try {
    chatId = decodeURIComponent(rawChatId)
  } catch {
    return { ok: false, result: { status: 400, body: { error: 'invalid_chat_id' } } }
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) return { ok: false, result: { status: 400, body: { error: 'invalid_body' } } }
  if (!chatExists(deps, chatId)) return { ok: false, result: { status: 404, body: { error: 'not_found' } } }
  return { ok: true, chatId, data: parsed.data }
}

export function dispatchWrite(deps: SiteApiDeps, method: string, path: string, body: unknown): RouteResult {
  if (path === SETTINGS) {
    if (method !== 'PUT') return { status: 405, body: { error: 'method_not_allowed' } }
    return writeSetting(deps, body)
  }
  const footerMatch = CHARACTER_FOOTER.exec(path)
  if (footerMatch?.[1]) {
    if (method !== 'PUT') return { status: 405, body: { error: 'method_not_allowed' } }
    let id: string
    try {
      id = decodeURIComponent(footerMatch[1])
    } catch {
      return { status: 400, body: { error: 'invalid_character_id' } }
    }
    if (typeof body === 'object' && body !== null && 'expectedRevision' in body) {
      try {
        const result = updateStudioFooter(
          deps,
          id,
          body as { expectedRevision: string; icon?: string | null; labels?: Record<string, string | null> }
        )
        return { status: 200, body: result }
      } catch (err) {
        if (err instanceof StudioPackError) return { status: err.status, body: { error: err.code } }
        throw err
      }
    }
    return new CharacterFooterWriter(deps).write(id, body)
  }
  const labelMatch = CHAT_LABEL.exec(path)
  if (labelMatch?.[1]) {
    const parsed = parseChatWrite(deps, method, labelMatch[1], body, labelBody)
    if (!parsed.ok) return parsed.result
    const label = parsed.data.label
    const changed = setChatLabel(deps.storage, { chatId: parsed.chatId, label, actor: SITE_ACTOR }, deps.now)
    return { status: 200, body: { chatId: parsed.chatId, label, changed } }
  }
  const match = CHAT_STATUS.exec(path)
  if (!match?.[1]) return { status: 404, body: { error: 'not_found' } }
  // Only a standalone installation takes a character with an activation.
  const schema: z.ZodType<z.infer<typeof statusBody>> =
    deps.installationMode === 'standalone' ? statusBody : hostStatusBody
  const parsed = parseChatWrite(deps, method, match[1], body, schema)
  if (!parsed.ok) return parsed.result
  const { character, characterRevision, expectedRevision } = parsed.data
  let changed: boolean
  try {
    if (parsed.data.status === 'active') {
      // A managed chat without a grant is refused before its character is looked at.
      deps.storage.read((db) => assertMayActivate(db, parsed.chatId))
      if (character !== undefined && characterRevision !== undefined && expectedRevision !== undefined) {
        const choice = { chatId: parsed.chatId, character, characterRevision, expectedRevision }
        return activateWithCharacter(deps, choice, SITE_ACTOR)
      }
      const error = new ChatBindingPolicy(deps).activationError(parsed.chatId)
      if (error) return { status: 400, body: { error } }
    }
    changed = setChatStatus(
      deps.storage,
      { chatId: parsed.chatId, status: parsed.data.status, actor: SITE_ACTOR },
      deps.now
    )
  } catch (error) {
    if (error instanceof AccessError) return { status: error.status, body: { error: error.code } }
    throw error
  }
  // After the commit, and also when the status was pending already.
  if (parsed.data.status === 'pending') deps.onPending?.(parsed.chatId)
  if (changed) deps.onWrite?.()
  return { status: 200, body: { chatId: parsed.chatId, status: parsed.data.status, changed } }
}
