import { join } from 'node:path'
import { z } from 'zod'
import type { PackSet } from '../character/loader.js'
import { NO_REPLY } from '../gateway/response.js'
import type { Logger } from '../records/logger.js'
import { listChats } from '../settings/chats.js'
import { resolveSettings } from '../settings/settings.js'
import type { Storage } from '../storage/database.js'
import { readPrivateText, writePrivateText } from './private-store.js'

// Standalone first-run progress and its one durable record (docs/trd/site.md#setup-progress).

const version = { schemaVersion: z.literal(1), at: z.iso.datetime() }
const recordSchema = z.discriminatedUnion('state', [
  z.strictObject({ ...version, state: z.literal('open'), completedBy: z.null() }),
  z.strictObject({ ...version, state: z.literal('complete'), completedBy: z.enum(['owner', 'existing']) })
])
type SetupRecord = z.infer<typeof recordSchema>
const confirmation = z.strictObject({})

export interface SetupMilestones {
  model: boolean
  whatsapp: boolean
  chat: boolean
  reply: 'none' | 'generated' | 'sent'
}

export interface SetupProgress {
  schemaVersion: 1
  state: SetupRecord['state']
  completedBy: SetupRecord['completedBy']
  milestones: SetupMilestones
  next: 'model' | 'whatsapp' | 'chat' | 'reply' | 'confirm' | null
}

export class StandaloneSetupError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** Completion was verified earlier in this run, although the record cannot be read now. */
    readonly completed = false
  ) {
    super(code)
  }
}

export interface StandaloneSetupDeps {
  dataRoot: string
  storage: Storage
  packs: () => PackSet
  /** True when an applied model revision runs. */
  modelRuns: () => boolean
  routeConnected: () => boolean
  /** True when the managed WhatsApp runtime's state is `ready`. */
  runtimeReady: () => boolean
  logger: Logger
  now?: () => Date
}

export function createStandaloneSetup(deps: StandaloneSetupDeps) {
  const path = join(deps.dataRoot, 'standalone', 'setup.json')
  const now = deps.now ?? (() => new Date())

  /** Turn, inbound and delivery records only: conversation rows are pruned long before these. A ledger row passed
   *  the delivery filter. Without one, a length equal to the no-reply sentinel's cannot be told from it. */
  const reply = (): SetupMilestones['reply'] => {
    const sent = deps.storage.read((db) =>
      db
        .prepare(
          `WITH replied AS (
             SELECT EXISTS(SELECT 1 FROM standalone_delivery d
                           WHERE d.turn_id = t.turn_id AND d.state = 'confirmed') AS sent,
                    EXISTS(SELECT 1 FROM standalone_delivery d WHERE d.turn_id = t.turn_id) AS issued,
                    t.reply_chars > 0 AND t.reply_chars <> @sentinel AND EXISTS(
                      SELECT 1 FROM inbound_message i
                      WHERE i.turn_id = t.turn_id AND i.chat_id = t.chat_id AND i.state = 'answered') AS answered
             FROM turn t
             JOIN chat c ON c.chat_id = t.chat_id AND c.status = 'active'
             WHERE t.state IN ('delivered', 'failed')
           )
           SELECT max(sent) FROM replied WHERE issued OR answered`
        )
        .pluck()
        .get({ sentinel: NO_REPLY.length })
    )
    return sent === null ? 'none' : sent === 1 ? 'sent' : 'generated'
  }

  /** A runtime state that cannot be read is not connected, and never breaks setup. */
  const runtimeReady = (): boolean => {
    try {
      return deps.runtimeReady()
    } catch {
      return false
    }
  }

  const milestones = (): SetupMilestones => {
    const loaded = deps.packs().packs
    return {
      model: deps.modelRuns(),
      whatsapp: deps.routeConnected() || runtimeReady(),
      chat: listChats(deps.storage).some((chat) => {
        const character = resolveSettings(deps.storage, chat)['character']?.value
        return chat.status === 'active' && typeof character === 'string' && loaded.has(character)
      }),
      reply: reply()
    }
  }

  const serialized = (record: Pick<SetupRecord, 'state' | 'completedBy'>): string =>
    JSON.stringify({ schemaVersion: 1, ...record, at: now().toISOString() }) + '\n'

  /** The last completion verified while this process runs. A damaged record cannot take it back. */
  let completed = false
  const unavailable = (): StandaloneSetupError => new StandaloneSetupError(503, 'setup_unavailable', completed)

  /** The first decision while its write has not succeeded. A restart before then decides again. */
  let unstored: string | undefined

  /** Writes a missing record only. An existing file, damaged or not, stays as it is. */
  const store = (): void => {
    if (unstored === undefined) return
    try {
      // A file that got there first replaces the decision only if it is a valid record.
      if (!writePrivateText(path, unstored)) recordSchema.parse(JSON.parse(readPrivateText(path, 4096) ?? ''))
      unstored = undefined
    } catch {
      deps.logger.warn('setup.unavailable')
      throw unavailable()
    }
  }

  /** True while the first start's decision could not be made. A later read makes it. */
  let undecided = false
  const decide = (): void => {
    const done = milestones()
    const existing = done.model && done.whatsapp && done.chat && done.reply !== 'none'
    completed = existing
    unstored = serialized(
      existing ? { state: 'complete', completedBy: 'existing' } : { state: 'open', completedBy: null }
    )
    undecided = false
  }

  const load = (): SetupRecord => {
    if (undecided)
      try {
        if (readPrivateText(path, 4096) === undefined) decide()
        else undecided = false
      } catch {
        throw unavailable()
      }
    store()
    try {
      const raw = readPrivateText(path, 4096)
      if (raw !== undefined) {
        const record = recordSchema.parse(JSON.parse(raw))
        completed = record.state === 'complete'
        return record
      }
    } catch {
      /* Reported below. The file is left as it is. */
    }
    throw unavailable()
  }

  const read = (): SetupProgress => {
    const { state, completedBy } = load()
    let done: SetupMilestones
    try {
      done = milestones()
    } catch {
      throw unavailable()
    }
    const next =
      state === 'complete'
        ? null
        : !done.model
          ? 'model'
          : !done.whatsapp
            ? 'whatsapp'
            : !done.chat
              ? 'chat'
              : done.reply === 'none'
                ? 'reply'
                : 'confirm'
    return { schemaVersion: 1, state, completedBy, milestones: done, next }
  }

  return {
    read,
    /** Decides the record once, at the first start that finds none. It never stops start-up. */
    seed(): void {
      try {
        if (unstored === undefined) {
          if (readPrivateText(path, 4096) !== undefined) {
            load()
            return
          }
          undecided = true
          decide()
        }
        store()
      } catch {
        deps.logger.warn('setup.unavailable')
      }
    },
    /** Records the owner's statement that the reply arrived. */
    confirm(input: unknown): SetupProgress {
      if (!confirmation.safeParse(input).success) throw new StandaloneSetupError(400, 'invalid_body')
      const progress = read()
      if (progress.state === 'complete') return progress
      if (progress.next !== 'confirm') throw new StandaloneSetupError(409, 'setup_incomplete')
      try {
        writePrivateText(path, serialized({ state: 'complete', completedBy: 'owner' }), true)
      } catch {
        throw unavailable()
      }
      completed = true
      return read()
    }
  }
}

export type StandaloneSetup = ReturnType<typeof createStandaloneSetup>
