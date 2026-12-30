import type { Db } from '../storage/database.js'
import { setupCommands } from './facts.js'
import {
  type CardOptions,
  cardClock,
  renderCard,
  renderHelp,
  renderList,
  renderSlash,
  type SlashInput
} from './render.js'
import {
  type Action,
  type Actor,
  AgentError,
  type AgentMoment,
  type AgentRuntime,
  type Authority,
  type ClientApp,
  type EndAccess,
  type InboundEvent,
  type Login,
  type Membership,
  type Outbox,
  type SessionRow,
  type Store,
  TEXT_TTL_MS
} from './types.js'
import { chooseVariant } from './voice.js'

type Speaker = Exclude<Actor, { door: 'mcp' }>
interface Options {
  store: Store
  outbox: Outbox
  authority: Authority
  membership: Membership
  login: Login
  endAccess: EndAccess
  lines: (chatId: string) => Record<AgentMoment, string[]>
}

interface Group {
  chatId: string
  name: string
}

function listing(db: Db, subject: string, now: Date) {
  const row = db
    .prepare<[string, string, string], { sessions: string; groups: string }>(
      'SELECT sessions,groups FROM agent_listing WHERE subject_id=? AND created_at>? AND created_at<=?'
    )
    .get(subject, new Date(+now - 30 * 60000).toISOString(), now.toISOString())
  if (!row) return
  return { sessions: JSON.parse(row.sessions) as string[], groups: JSON.parse(row.groups) as string[] }
}

function machines(db: Db, subject: string) {
  return db
    .prepare<[string], { id: string; machine: string; app: ClientApp; sessions: number; waiting: number }>(
      `
    SELECT c.connection_id AS id,c.machine,c.app,count(DISTINCT s.session_id) AS sessions,count(m.message_id) AS waiting
    FROM agent_connection c LEFT JOIN agent_session s USING(connection_id)
    LEFT JOIN agent_message m ON m.session_id=s.session_id AND m.state IN ('waiting','reserved')
    WHERE c.subject_id=? AND c.state='active' GROUP BY c.connection_id ORDER BY c.machine,c.app`
    )
    .all(subject)
}

function groupIndex(label: string) {
  let n = 0
  for (const char of label) n = n * 26 + char.charCodeAt(0) - 64
  return n - 1
}

function listBody(
  db: Db,
  subject: string,
  sessions: SessionRow[],
  groups: Group[],
  empty: { machine: string; app: ClientApp }[],
  now: Date,
  page: number,
  timeZone?: string
) {
  const clock = cardClock(timeZone)
  const missed: { session: string; moment: AgentMoment; time: string }[] = []
  const render = () => renderList({ sessions, groups, empty, now, page, missed })
  let body = render()
  const moments = { picked_up: 'pickedUp', expired: 'expired', cancelled: 'cancelled' } as const
  const updates = db
    .prepare<[string], { session: string; outcome: keyof typeof moments; at: string }>(
      `
    SELECT session_name AS session,outcome,at FROM agent_outcome WHERE subject_id=? ORDER BY at,rowid LIMIT 201`
    )
    .all(subject)
  let about: string | undefined
  // The acknowledgement clears a timestamp prefix. Never split a batch with the same timestamp.
  for (const [index, update] of updates.entries()) {
    missed.push({ session: update.session, moment: moments[update.outcome], time: clock.format(new Date(update.at)) })
    if (updates[index + 1]?.at === update.at || index === 200) continue
    const candidate = render()
    if (candidate.length > 3900 || candidate === body) break
    body = candidate
    about = update.at
  }
  return { body, about }
}

/** The leading /dev, a whole sign-in code or a send code. The gateway adapter must hold the same texts. */
export function readCommand(text: string) {
  // The adapter already removes verified group addresses. Never execute an example in prose.
  const command = /^\s*\/dev(?=$|\s|[.,!?;:](?=\s|$))/i.exec(text)
  // A copied code keeps its WhatsApp style marks. A code has a digit.
  const auth = /^(link|yes|no)\s+([a-z0-9]{4})$/i.exec(text.replace(/[`*_~]/g, '').trim())
  const send = /^(send|cancel)\s+([a-z]\d)$/i.exec(text.trim())
  return { command, send, login: auth && /[0-9]/.test(auth[2]!) ? auth : null }
}

/** Where an address may stand. The gateway helper reads with the same ones (`_ADDRESSES`). */
const addresses = [
  /(?!)/g,
  /@\d+[,:;.-]*/g,
  /@[^\s,:;]+[,:;.]*/g,
  /@\S+/g,
  // A code word typed against an address counts, wherever the address ends.
  /@\S+?(?:(?=(?:link|yes|no|send|cancel)\s)|[,:;.-](?=\/dev)|(?=\s|$))/gi
]

/**
 * Whether the text is a command or a code in any reading: never chat, a draft or an agent message. Wider than what
 * runs: an address can stand anywhere, and a helper's parser also takes U+001C to U+001F and U+0085 as white space.
 * Style marks are dropped for codes only: `~/dev` is a path.
 */
export function isPrivateText(text: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters in question.
  const spaced = text.replace(/[\x1c-\x1f\x85]/g, ' ')
  const unstyled = spaced.replace(/[`*_~]/g, '')
  // A numbered or punctuated address keeps what is typed against it. Any other one goes with its whole word.
  return addresses.some((address) => {
    if (readCommand(spaced.replace(address, ' ').trim()).command) return true
    const { send, login } = readCommand(unstyled.replace(address, ' ').trim())
    return !!(send || login)
  })
}

export function createCommands(runtime: AgentRuntime, options: Options) {
  const { store, outbox, authority, membership, login, endAccess } = options

  function run(db: Db, actor: Speaker, event: InboundEvent): boolean {
    const { chatId, subjectId, chatType } = actor
    const group = chatType === 'group'
    const { command, login: typed } = readCommand(event.text)
    const auth = group ? null : typed
    const code = auth && auth[2]!.toUpperCase()
    if (!auth && !command) return false
    const now = runtime.now()
    const base = { class: 'reply', chatId, forSubject: subjectId, replyTo: event.mid } as const
    const text = (body: string) => ({ body, deadline: new Date(+now + TEXT_TTL_MS) })
    function slash(body: string, about?: string) {
      outbox.queue(db, { ...base, moment: 'slash', text: text(body), about })
      return true
    }
    function reply(input: SlashInput) {
      return slash(renderSlash(input))
    }
    function allowed(action: Action) {
      try {
        authority.check(db, actor, action)
        return true
      } catch (error) {
        if (error instanceof AgentError && error.code === 'not_allowed') return false
        throw error
      }
    }

    function card(input: Omit<CardOptions, 'line'>) {
      const { moment } = input
      const lines = options.lines(chatId)[moment]
      const variant = chooseVariant(db, chatId, moment, lines)
      const body = renderCard({ ...input, line: lines[variant]! })
      outbox.queue(db, { ...base, moment, text: text(body), variant })
      return true
    }

    if (auth && code) {
      if (!allowed({ do: 'link' })) {
        outbox.queue(db, { ...base, moment: 'notAllowed' })
        return true
      }
      const verb = auth[1]!.toLowerCase()
      if (verb === 'link') {
        const info = login.link(subjectId, code)
        if (info) {
          const next: string[] = []
          if (info.twin) next.push('You Already Have A `' + info.machine + '`')
          if (!info.verified) next.push('This App Is Unverified')
          next.push('Reply `yes ' + code + '` Only If You Started This On Your Computer Just Now')
          return card({ moment: 'connect', machine: info.machine, app: info.app, next })
        }
      } else {
        const machine = db
          .prepare<[string, string], string>(
            "SELECT machine FROM agent_login WHERE subject_id=? AND link_code=? AND state='claimed'"
          )
          .pluck()
          .get(subjectId, code)
        if (login.answer(subjectId, code, verb === 'yes')) {
          return verb === 'yes'
            ? card({ moment: 'connected', machine })
            : card({ moment: 'cancelled', cancelledLogin: true })
        }
        db.prepare("INSERT INTO agent_event VALUES (?,'code_expired',?)").run(subjectId, now.toISOString())
      }
      return card({ moment: 'trouble', next: ['That Code Is Not Valid Now'] })
    }

    const args = event.text
      .slice(command![0].length)
      .replace(/^[.,!;:]/, '')
      .trim()
    const paging = /^page\s+([1-9]\d*)$/i.exec(args)
    const page = paging ? Number(paging[1]) : 1
    const list = !args || !!paging
    if (!allowed({ do: group || list ? 'list' : 'manage' })) {
      return group ? slash(renderList({ sessions: [], groupId: chatId, now })) : reply({ kind: 'notAllowed' })
    }
    if (group) {
      if (!list || !Number.isSafeInteger(page)) return reply({ kind: 'dmOnly' })
      outbox.queue(db, { ...base, moment: 'slash', page })
      return true
    }
    if (/^(help|page|share|unshare|status-only|forget|disconnect)$/i.test(args) || /^[?？]|[?？]$/.test(args))
      return slash(renderHelp(!!runtime.held))
    const disconnect = /^disconnect\s+(.+)$/i.exec(args)
    if (disconnect || /^data$/i.test(args)) {
      const connections = machines(db, subjectId)
      if (!disconnect) {
        const counts = new Map<string, number>()
        for (const row of connections) counts.set(row.machine, (counts.get(row.machine) ?? 0) + row.waiting)
        return reply({ kind: 'data', machines: Array.from(counts, ([machine, waiting]) => ({ machine, waiting })) })
      }
      const machine = disconnect[1]!
      const matches = connections.filter((row) => row.machine === machine)
      if (!matches.length) return reply({ kind: 'missing', item: 'Machine', value: machine })
      const result = reply({
        kind: 'disconnect',
        machine,
        agents: matches.map((row) => row.app),
        sessions: matches.reduce((n, row) => n + row.sessions, 0),
        waiting: matches.reduce((n, row) => n + row.waiting, 0)
      })
      for (const row of matches) endAccess({ connection: row.id }, 'user')
      return result
    }

    const snapshot = listing(db, subjectId, now)
    if (list) {
      if (paging && !snapshot) return reply({ kind: 'stale' })
      let sessions = store.sessions(db, { subjectId })
      let groups = db
        .prepare<[string], Group>(
          `
        SELECT chat_id AS chatId,name FROM agent_group JOIN agent_member USING(chat_id)
        WHERE subject_id=? ORDER BY name,chat_id`
        )
        .all(subjectId)
        .filter((g) => membership.has(db, g.chatId, subjectId, 600000))
      if (paging && snapshot) {
        // Rehydrate by id only. A hole would cause renderList to shift every following number.
        const current = new Map(sessions.map((s) => [s.id, s]))
        const available = new Map(groups.map((g) => [g.chatId, g]))
        sessions = snapshot.sessions.flatMap((id) => current.get(id) ?? [])
        groups = snapshot.groups.flatMap((id) => available.get(id) ?? [])
        if (sessions.length !== snapshot.sessions.length || groups.length !== snapshot.groups.length)
          return reply({ kind: 'stale' })
      } else {
        db.prepare(`INSERT OR REPLACE INTO agent_listing(subject_id,sessions,groups,created_at) VALUES(?,?,?,?)`).run(
          subjectId,
          JSON.stringify(sessions.map((s) => s.id)),
          JSON.stringify(groups.map((g) => g.chatId)),
          now.toISOString()
        )
      }
      const connections = machines(db, subjectId)
      if (!sessions.length && !connections.length)
        return reply({ kind: 'setup', apps: setupCommands(runtime.config.publicUrl) })
      const empty = connections.filter((row) => !row.sessions)
      const { body, about } = listBody(db, subjectId, sessions, groups, empty, now, page, runtime.timeZone)
      return slash(body, about)
    }

    const share = /^share\s+(\d+)\s+to\s+([a-z]+)$/i.exec(args)
    const unshare = /^unshare\s+(\d+)\s+from\s+([a-z]+)$/i.exec(args)
    const status = /^status-only\s+(\d+)(\s+off)?$/i.exec(args)
    const forget = /^forget\s+(\d+)$/i.exec(args)
    const number = (share ?? unshare ?? status ?? forget)?.[1]
    if (!number) return reply({ kind: 'invalid' })
    if (!snapshot) return reply({ kind: 'stale' })
    const id = snapshot.sessions[Number(number) - 1]
    const row = id && store.session(db, id)
    if (!row || row.subjectId !== subjectId) return reply({ kind: 'missing', item: 'Session', value: number })
    const session = row.name
    if (forget) {
      const waiting = db
        .prepare<[string], number>(
          "SELECT count(*) FROM agent_message WHERE session_id=? AND state IN ('waiting','reserved')"
        )
        .pluck()
        .get(row.id)!
      reply({ kind: 'forget', session, waiting })
      endAccess({ session: row.id }, 'user')
      return true
    }
    if (status) {
      const on = !status[2]
      db.prepare('UPDATE agent_session SET status_only=? WHERE session_id=?').run(Number(on), row.id)
      return reply({ kind: 'status-only', session, on })
    }
    const label = (share ?? unshare)![2]!.toUpperCase()
    const target = snapshot.groups[groupIndex(label)]
    if (!target) return reply({ kind: 'missing', item: 'Group', value: label })
    const name = db.prepare<[string], string>('SELECT name FROM agent_group WHERE chat_id=?').pluck().get(target)
    const shared = row.shares.some((s) => s.chatId === target)
    if (unshare) {
      if (!shared) return reply({ kind: 'notShared' })
      const cancelled = db
        .prepare<[string, string], number>(
          "SELECT count(*) FROM agent_group_post WHERE session_id=? AND chat_id=? AND state='armed'"
        )
        .pluck()
        .get(row.id, target)
      reply({ kind: 'unshare', session, group: name ?? label, cancelled })
      endAccess({ share: { session: row.id, chatId: target } }, 'user')
      return true
    }
    if (!allowed({ do: 'share', session: row.id, chatId: target }) || !name) {
      const active = db.prepare("SELECT 1 FROM chat WHERE chat_id=? AND type='group' AND status='active'").get(target)
      return reply({ kind: active && runtime.enabledHere(target) ? 'left' : 'disabled' })
    }
    if (shared) return reply({ kind: 'alreadyShared' })
    db.prepare('INSERT INTO agent_share(session_id,chat_id,shown_name,created_at) VALUES(?,?,?,?)').run(
      row.id,
      target,
      session,
      now.toISOString()
    )
    return reply({ kind: 'share', session, group: name })
  }

  return (db: Db, actor: Speaker, event: InboundEvent): boolean => {
    try {
      return run(db, actor, event)
    } catch (error) {
      if (error instanceof AgentError) throw error
      throw new AgentError('internal', 'Command failed.')
    }
  }
}
