import { type DeliverySettings, mayDeliver } from '../turn/deliver.js'
import { createAgentsAdmin } from './admin.js'
import { createAuthority } from './authority.js'
import { createCommands } from './commands.js'
import { createEndAccess } from './end-access.js'
import { withEndNotices } from './end-notices.js'
import { explainOnce } from './explain.js'
import { createFacts } from './facts.js'
import { createFiles } from './files.js'
import { createAgentsGateway } from './gateway.js'
import { createHandoff } from './handoff.js'
import { createIngress } from './ingress.js'
import { createLifecycle } from './lifecycle.js'
import { createMembership } from './membership.js'
import { createLogin } from './oauth.js'
import { createOutbox, sweepDeliveries } from './outbox.js'
import { createReplies, waitingQuestion } from './replies.js'
import { mayRequest } from './requests.js'
import { createAgentServer } from './server.js'
import { createSessions } from './sessions.js'
import { createSpool } from './spool.js'
import { createStore } from './store.js'
import type {
  AgentMoment,
  AgentRuntime,
  AgentsService,
  BridgeCapabilities,
  EndAccess,
  Explain,
  Membership,
  Outbox
} from './types.js'

interface Options {
  selfIds: readonly string[]
  gatewayToken: string
  settings: (chatId: string) => DeliverySettings
  lines: (chatId: string) => Record<AgentMoment, string[]>
  packId: (chatId: string) => string
  outage: (chatId: string) => string
  packsMissingLines: () => string[]
  checkPack: (chatId: string) => void
  explain?: Explain
  spendAllows: () => boolean
}

function bridge(runtime: AgentRuntime, options: Options, outbox: Outbox) {
  const started = runtime.now()
  let capabilities: BridgeCapabilities | null = null
  let seen: Date | undefined
  const requested = new Map<string, number>()
  /** Only a card the person has, or gets with this poll. One held back by quiet hours asks nothing yet. */
  function asked(chat: string, at: string, due: ReadonlySet<string>) {
    return runtime.storage.read((db) => {
      const subject = db
        .prepare<[string], string>("SELECT subject_id FROM agent_person WHERE dm_chat_id=? AND state='allowed'")
        .pluck()
        .get(chat)
      const card = subject ? waitingQuestion(db, subject, chat, at)?.card : undefined
      return !!card && (card.state !== 'pending' || due.has(card.id))
    })
  }
  const poll: AgentsService['poll'] = (available) => {
    const now = runtime.now()
    seen = now
    // Standalone serves direct messages only, whatever the adapter claims.
    capabilities = runtime.held
      ? { send: available.send, mentions: false, groups: false, resolveLid: false }
      : { ...available }
    const on = runtime.config.enabled === 'on'
    if (on) sweepDeliveries(runtime, now)
    const deliveries = on ? outbox.due(now) : []
    const due = new Set(deliveries.map(({ id }) => id))
    const members: string[] = []
    const requests: string[] = []
    const chats: ReturnType<AgentsService['poll']>['chats'] = []
    const rows = runtime.storage.read((db) =>
      db
        .prepare<
          [string],
          {
            chat_id: string
            wa_id: string
            type: string
            status: string
            marked: number
            checked_at: string | null
            approval: number
          }
        >(
          `SELECT chat_id,wa_id,type,status,g.checked_at,
       c.chat_id IN (SELECT chat_id FROM agent_draft WHERE state='open' AND expires_at>?) approval,
       (EXISTS(SELECT 1 FROM agent_native n WHERE n.chat_id=c.chat_id)
       OR EXISTS(SELECT 1 FROM agent_outbox o WHERE o.chat_id=c.chat_id AND o.state IN ('pending','unknown','claimed'))) marked
       FROM chat c LEFT JOIN agent_group g USING(chat_id)
       WHERE status='active' OR marked`
        )
        .all(now.toISOString())
    )
    for (const row of rows) {
      // Without access, this DM is ordinary chat apart from a request.
      const asks =
        on &&
        row.type === 'dm' &&
        row.status === 'active' &&
        runtime.storage.read((db) => mayRequest(runtime, db, row.wa_id))
      if (asks && !options.settings(row.chat_id).muted) requests.push(row.wa_id)
      const enabled = on && !asks && row.status === 'active' && runtime.enabledHere(row.chat_id)
      if (!enabled && !row.marked) continue
      const approval =
        enabled && row.type === 'dm' && (row.approval || asked(row.chat_id, now.toISOString(), due)) ? true : undefined
      chats.push({
        id: row.wa_id,
        on: enabled,
        outage: options.outage(row.chat_id),
        approval
      })
      if (!enabled || row.type !== 'group') continue
      if (row.checked_at && +now - Date.parse(row.checked_at) < 300000) continue
      const last = requested.get(row.chat_id)
      if (last !== undefined && +now >= last && +now - last < 30000) continue
      requested.set(row.chat_id, +now)
      members.push(row.wa_id)
    }
    return { members, chats, deliveries, requests }
  }
  function check(now: Date) {
    if (runtime.config.enabled !== 'on') return
    if (+now - +(seen ?? started) >= 120000) runtime.alert('agents_adapter_silent')
    const due = runtime.storage.read((db) =>
      db
        .prepare<[string], string>("SELECT chat_id FROM agent_outbox WHERE state='pending' AND not_before<=?")
        .pluck()
        .all(new Date(+now - 300000).toISOString())
    )
    if (due.some((chat) => mayDeliver(options.settings(chat), { kind: 'agent_update' }, now).allowed))
      runtime.alert('agents_delivery_stuck')
  }
  return { poll, check, status: () => ({ capabilities, adapterSeenAt: seen?.toISOString() ?? null }) }
}

/** Missing proof invalidates a send. Only a fresh participant list can establish a departure. */
function watchShares(
  runtime: AgentRuntime,
  base: Membership,
  endAccess: EndAccess,
  outbox: ReturnType<typeof createOutbox>
): Membership {
  return {
    has: base.has,
    put(chat, name, people) {
      if (runtime.config.enabled !== 'on') return false
      const known = base.put(chat, name, people)
      if (!known) {
        outbox.unverified(chat, runtime.now())
        return false
      }
      const left = runtime.storage.read((db) =>
        db
          .prepare<[string], { session: string; chatId: string }>(
            `SELECT h.session_id AS session,h.chat_id AS chatId FROM agent_share h
          JOIN chat USING(chat_id) JOIN agent_session USING(session_id) JOIN agent_connection a USING(connection_id)
          WHERE chat.wa_id=? AND NOT EXISTS (
            SELECT 1 FROM agent_member WHERE chat_id=h.chat_id AND subject_id=a.subject_id)`
          )
          .all(chat)
      )
      for (const share of left) endAccess({ share }, 'left')
      return true
    }
  }
}

export function createAgents(runtime: AgentRuntime, options: Options) {
  const on = runtime.config.enabled === 'on'
  const spool = createSpool(runtime)
  const endAccess: EndAccess = withEndNotices(runtime, createEndAccess(runtime, spool), {
    queue: (db, item) => outbox.queue(db, item),
    lines: (chat) => options.lines(chat).trouble,
    wake: () => handoff.wake()
  })
  const store = createStore(runtime, endAccess)
  const base = createMembership(runtime, options.selfIds)
  const authority = createAuthority(runtime, base)
  const outbox = createOutbox(runtime, {
    store,
    authority,
    spool,
    gatewayToken: options.gatewayToken,
    lines: options.lines,
    settings: options.settings,
    mentions: (): boolean => adapter.status().capabilities?.mentions ?? false
  })
  const adapter = bridge(runtime, options, outbox)
  const membership = watchShares(runtime, base, endAccess, outbox)
  const handoff = createHandoff(runtime, { store, authority, spool, outbox })
  const lifecycle = createLifecycle(runtime, { spool, handoff, endAccess })
  lifecycle.recover()
  const login = on ? createLogin(runtime, endAccess) : undefined
  const commands = login
    ? createCommands(runtime, { store, outbox, authority, membership, login, endAccess, lines: options.lines })
    : () => false
  const replies = createReplies(runtime, { store, outbox, authority, spool, waiting: handoff.waiting })
  const service: AgentsService = {
    ...createSessions(runtime, { store, authority, spool, outbox, settings: options.settings }),
    ...createFiles(runtime, authority, outbox),
    ...createFacts(runtime, store),
    prepare: replies.prepare,
    reserve: handoff.reserve,
    settle: handoff.settle,
    shutdown: handoff.shutdown,
    poll: adapter.poll,
    ingress: createIngress(runtime, {
      authority,
      commands,
      reply: replies.reply,
      wake: handoff.wake,
      muted: (chat) => !!options.settings(chat).muted,
      outbox,
      explain: (input, subjectId) =>
        explainOnce(
          runtime,
          { spool, outbox, explain: options.explain, spendAllows: options.spendAllows },
          { ...input, subjectId, packId: options.packId(input.dmChatId) }
        )
    }),
    sweep(now) {
      const result = lifecycle.sweep(now)
      adapter.check(now)
      return result
    }
  }
  const listener = login ? createAgentServer(runtime, login, service) : undefined
  const admin = createAgentsAdmin(runtime, {
    endAccess,
    checkPack: options.checkPack,
    outbox,
    status: () => ({
      ...adapter.status(),
      listener: !!listener?.listening,
      publicUrl: runtime.config.publicUrl,
      packsMissingLines: options.packsMissingLines()
    })
  })
  const gateway = createAgentsGateway(service, outbox, membership, runtime.now)
  return { service, authority, admin, gateway, listener, membership, outbox, endAccess, refuse: handoff.refuse }
}
