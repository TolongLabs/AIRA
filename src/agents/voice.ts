import type { Db } from '../storage/database.js'
import { selectLine } from './render.js'
import type { AgentMoment } from './types.js'

/** A reply can be rendered before claim. Count both queued replies and cards already claimed. */
export function chooseVariant(db: Db, chat: string, moment: AgentMoment, lines: string[]) {
  const previous = db
    .prepare<[string, string], number>(
      `SELECT variant FROM agent_outbox WHERE chat_id=? AND moment=? AND variant IS NOT NULL
       ORDER BY coalesce(claimed_at,created_at) DESC,rowid DESC LIMIT 1`
    )
    .pluck()
    .get(chat, moment)
  return selectLine(lines, previous ?? null)
}
