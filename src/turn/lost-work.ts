import type { Db } from '../storage/database.js'
import { words } from '../tools/commands.js'

// What a lost turn committed before it was lost, and the reply code writes for it in place of running the message
// again (docs/trd/reliability.md#repeat-requests).

/** Receipts of a commit that changed nothing: its call may run again. */
const NOTHING_CHANGED = ['research.topic_requested', 'research.busy', 'research.no_offer', 'memory.forget_barrier']

type LostReceipt = {
  receiptId: string
  callId: string
  kind: string
  tool: string
  target: string | null
  state: string | null
}

export interface LostWork {
  turnId: string
  /** False while a newer message of the sender waits for its own repeat of the lost turn: the receipts stay for it. */
  move: boolean
  receipts: LostReceipt[]
}

/**
 * The state changes committed by the turn that lost this message. Only for the sender that turn acted as: nobody is
 * told what another member's action was. Undefined when there are none, or when the message is settled.
 */
export function lostWork(db: Db, chatId: string, mid: string): LostWork | undefined {
  const turn = db
    .prepare(
      `SELECT turn.turn_id AS turnId, NOT EXISTS (SELECT 1 FROM inbound_message newer
           WHERE newer.chat_id = i.chat_id AND newer.turn_id = i.turn_id AND newer.sender_id = i.sender_id
             AND newer.state = 'received' AND newer.rowid > i.rowid) AS move
       FROM inbound_message i JOIN turn ON turn.turn_id = i.turn_id AND turn.chat_id = i.chat_id
       WHERE i.chat_id = ? AND i.mid = ? AND i.state = 'received' AND turn.sender_id = i.sender_id
         AND turn.state IN ('interrupted', 'failed') AND turn.kind <> 'scheduled'`
    )
    .get(chatId, mid) as { turnId: string; move: number } | undefined
  if (!turn) return undefined
  const receipts = db
    .prepare(
      `SELECT receipt_id AS receiptId, call_id AS callId, kind, tool, target, state FROM receipt
       WHERE chat_id = ? AND turn_id = ? AND kind NOT IN (SELECT value FROM json_each(?))
       ORDER BY rowid`
    )
    .all(chatId, turn.turnId, JSON.stringify(NOTHING_CHANGED)) as LostReceipt[]
  return receipts.length > 0 ? { turnId: turn.turnId, move: turn.move === 1, receipts } : undefined
}

/** Moves the lost turn's results and receipts to the turn that repeats the message, so a second loss finds them. */
export function takeOverLostWork(db: Db, chatId: string, lost: LostWork, turnId: string): void {
  if (!lost.move) return
  for (const table of ['tool_result', 'receipt']) {
    db.prepare(`UPDATE ${table} SET turn_id = ? WHERE chat_id = ? AND turn_id = ?`).run(turnId, chatId, lost.turnId)
  }
}

/** The place of a receipt's direct command among those of its message, from its call id. Undefined for other calls. */
function placeOf(receipt: LostReceipt): number | undefined {
  const found = /:command(?::(\d+))?$/.exec(receipt.callId)
  return found ? Number(found[1] ?? 0) : undefined
}

/**
 * Splits the work of a lost turn over the commands of the repeated message. A command whose own tool committed is
 * done and answered from its receipts. A direct command takes the receipt of its own place: another one of the same
 * tool can have changed nothing. The model makes the calls of the other commands, so those go by their tool.
 */
export function committedCommands<T extends { tool: string; kind: string }>(
  commands: readonly T[],
  receipts: readonly LostReceipt[]
): { done: Set<T>; answered: LostReceipt[] } {
  const done = new Set<T>()
  const answered = new Set<LostReceipt>()
  const byModel = receipts.filter((receipt) => placeOf(receipt) === undefined)
  const left = new Map<string, number>()
  for (const { tool } of byModel) left.set(tool, (left.get(tool) ?? 0) + 1)
  const direct = commands.filter((command) => command.kind === 'direct')
  for (const [place, command] of direct.entries()) {
    const own = receipts.filter((receipt) => placeOf(receipt) === place && receipt.tool === command.tool)
    if (own.length > 0) done.add(command)
    for (const receipt of own) answered.add(receipt)
  }
  // A command that was switched off since moves the later ones, so a receipt left over still stands for one of its tool.
  for (const receipt of receipts) {
    if (placeOf(receipt) === undefined || answered.has(receipt)) continue
    const command = direct.find((item) => item.tool === receipt.tool && !done.has(item))
    if (command) done.add(command)
    if (direct.some((item) => item.tool === receipt.tool)) answered.add(receipt)
  }
  for (const command of commands) {
    if (command.kind === 'direct') continue
    const count = left.get(command.tool) ?? 0
    if (count === 0) continue
    done.add(command)
    left.set(command.tool, count - 1)
    for (const receipt of byModel) if (receipt.tool === command.tool) answered.add(receipt)
  }
  return { done, answered: receipts.filter((receipt) => answered.has(receipt)) }
}

const SAID: Record<string, string> = {
  'reminder.created': '**Reminder Set**',
  'reminder.cancelled': '**Reminder Cancelled**',
  'mute.on': '**Proactive Messages Are Off Here**',
  'mute.off': '**Proactive Messages Are On Here**',
  'research.queued': '**Research Started**',
  'research.pdf': '**PDF Report Ready**',
  'report.created': '**Document Ready**',
  'memory.noted': '**Noted**',
  'memory.forgotten': '**Forgotten**',
  'lingo.noted': '**Word Noted**',
  'photo.found': '**Photo Found**',
  'feedback.opened': '**Report Link Opened**\nSend /report to get it again',
  'lesson.song_saved': '**Song Saved**',
  'lesson.gloss_set': '**Word Saved**',
  'library.written': '**Library Updated**'
}

/**
 * One line for each change, read from storage. `receiptIds` are those whose file, if any, is still stored: the
 * delivery step attaches it.
 */
export function describeLostWork(
  db: Db,
  receipts: readonly LostReceipt[],
  when: (iso: string) => string
): { text: string; receiptIds: string[] } {
  const receiptIds: string[] = []
  const lines = receipts.map((receipt) => {
    let line = SAID[receipt.kind] ?? `**Done: ${words(receipt.tool)}**`
    const state = (receipt.state === null ? {} : JSON.parse(receipt.state)) as { attachment?: unknown; dueAt?: unknown }
    if (receipt.kind === 'reminder.created') {
      const text = db.prepare('SELECT text FROM reminder WHERE reminder_id = ?').pluck().get(receipt.target)
      if (typeof text === 'string' && typeof state.dueAt === 'string') line += `\n${text}, ${when(state.dueAt)}`
    }
    const file = state.attachment
    if (typeof file === 'string' && !db.prepare('SELECT 1 FROM file WHERE path = ?').get(file)) {
      return `${line}\nIts file is no longer stored`
    }
    receiptIds.push(receipt.receiptId)
    return line
  })
  return { text: lines.join('\n\n'), receiptIds }
}
