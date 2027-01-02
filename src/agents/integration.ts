import type { PackSet } from '../character/loader.js'
import type { Config } from '../config/schema.js'
import { addSpend, spendState } from '../models/spend.js'
import type { ModelClient } from '../models/types.js'
import type { Logger } from '../records/logger.js'
import { recordModelCall } from '../records/turn-record.js'
import { getChat } from '../settings/chats.js'
import { resolveSettings } from '../settings/settings.js'
import type { Storage } from '../storage/database.js'
import type { AgentsTools } from '../tools/core/agents.js'
import type { Alerter } from '../turn/alerts.js'
import { deliverySettings } from '../turn/deliver.js'
import type { TurnContext, TurnInput } from '../turn/types.js'
import { createExplain } from './explain.js'
import { createAgents } from './service.js'
import { type Actor, AgentError, type AgentRuntime } from './types.js'

interface Dependencies {
  storage: Storage
  root: string
  now: () => Date
  config: Config
  logger: Logger
  alerter: Alerter
  /** Raises the spend alert when a call of this cost crosses a mark. Called before the cost is added. */
  alertSpend: (costUsd: number | undefined) => void
  diskOk: () => boolean
  /** A candidate core starts no sweep. */
  standby?: boolean
  packs: () => PackSet
  gatewayToken?: string
  api?: { client: ModelClient; model: string }
  /** Standalone only: the negotiated capability. It also limits the service to direct messages. */
  transport?: { held(): boolean; route(): string | null; heal(): void }
}

export function integrateAgents(deps: Dependencies) {
  const { storage, root, config, now, api, logger, alerter, transport } = deps
  const on = config.agents.enabled === 'on'
  const settings = (id: string) => {
    const chat = getChat(storage, id)
    return chat?.status === 'active' ? resolveSettings(storage, chat) : {}
  }
  const packId = (id: string) => {
    const character = settings(id)['character']?.value
    return typeof character === 'string' ? character : ''
  }
  // A poll can cover many chats. Read the pack files only once in a synchronous batch.
  let cached: PackSet | undefined
  const packs = () => {
    if (!cached) {
      cached = deps.packs()
      queueMicrotask(() => {
        cached = undefined
      })
    }
    return cached.packs
  }
  const held = () => transport?.held() !== false
  const group = (id: string) => getChat(storage, id)?.type === 'group'
  let neutralAt = -Infinity
  const runtime: AgentRuntime = {
    root,
    storage,
    now,
    config: config.agents,
    timeZone: config.format.timeZone,
    diskOk: deps.diskOk,
    standby: deps.standby,
    enabledHere: (id) => settings(id)['features.agents']?.value === true && !(transport && group(id)),
    ...(transport ? { held: () => transport.held(), route: () => transport.route() } : {}),
    alert: (kind) => alerter.raise(kind, {}),
    log: (event, fields) => logger.info(event, fields)
  }
  const explain = api
    ? createExplain({
        client: api.client,
        model: api.model,
        now,
        pack(id) {
          const pack = packs().get(id)
          if (!pack) throw new AgentError('unavailable', 'Character unavailable.')
          return pack
        },
        record(cost) {
          deps.alertSpend(cost.costUsd)
          storage.tx((db) => {
            recordModelCall(db, { ...cost, effort: 'normal' })
            if (cost.inputTokens !== undefined && cost.outputTokens !== undefined)
              addSpend(
                db,
                {
                  role: cost.role,
                  counted: true,
                  costUsd: cost.costUsd ?? 0,
                  inputTokens: cost.inputTokens,
                  outputTokens: cost.outputTokens
                },
                now
              )
          })
        }
      })
    : undefined
  const agents = createAgents(runtime, {
    selfIds: config.gateway.selfIds,
    gatewayToken: deps.gatewayToken ?? '',
    settings: (id) => deliverySettings(settings(id)),
    checkPack(id) {
      if (!deps.packs().packs.get(packId(id))?.lines.agents)
        throw new AgentError('pack_lines_missing', 'Character needs agent lines.')
    },
    lines(id) {
      const lines = packs().get(packId(id))?.lines.agents
      if (lines) return lines
      if (+now() - neutralAt >= 86400000) {
        neutralAt = +now()
        runtime.alert('agents_neutral_line')
      }
      const fallback = packs().get('example')?.lines.agents
      if (!fallback) throw new AgentError('pack_lines_missing', 'Character needs agent lines.')
      return fallback
    },
    packId,
    outage: (id) =>
      packs().get(packId(id))?.lines.unavailable ??
      packs().get('example')?.lines.unavailable ??
      'Please try again later.',
    packsMissingLines: () =>
      [...deps.packs().packs]
        .filter(([, p]) => !p.lines.agents)
        .map(([id]) => id)
        .sort(),
    explain,
    spendAllows: () => spendState(storage, config.llm.monthlyBudgetUsd, now).backgroundAllowed
  })
  const { authority, service, listener, endAccess, refuse } = agents
  const available = (context: TurnContext) => held() && !(transport && context.chat.type === 'group')
  function actor(context: TurnContext): Actor | null {
    if (!on || context.kind === 'scheduled' || !available(context)) return null
    return {
      door: 'turn',
      chatType: context.chat.type,
      chatId: context.chat.chatId,
      subjectId: context.agentPerson?.() ?? ''
    }
  }
  const tools: AgentsTools | undefined = on
    ? {
        service,
        actor,
        canPrepare(a) {
          if (!a.subjectId) return false
          const sessions = service.lookup(a, 'sessions')
          return Array.isArray(sessions) && sessions.length > 0
        }
      }
    : undefined
  if (!on) logger.info('agents.disabled', {})
  // The listener follows the capability. One change runs at a time.
  let host: string | undefined
  let changing: Promise<void> = Promise.resolve()
  let deadline = 0
  async function apply(open: boolean) {
    if (!listener || host === undefined || deadline) return
    if (open && held() && !listener.listening) {
      await new Promise<void>((resolve, reject) => {
        const fail = (error: Error) => reject(error)
        listener.once('error', fail)
        listener.listen(config.agents.port, host, () => {
          listener.off('error', fail)
          resolve()
        })
      })
    } else if ((!open || !held()) && listener.listening) {
      const closed = new Promise<void>((resolve) => listener.close(() => resolve()))
      // One moment for the refused waits to be written, then every socket goes.
      await new Promise((resolve) => setTimeout(resolve, 50))
      listener.closeAllConnections()
      await closed
    }
  }
  function reconcile() {
    // What was seen now: a lapse closes the listener even when the next lease opens it straight after.
    const open = held()
    changing = changing.catch(() => {}).then(() => apply(open))
    return changing
  }
  function sync() {
    if (deadline) return
    try {
      transport?.heal()
    } catch {
      logger.error('agents.revoke_failed', {})
    }
    if (!held()) refuse()
    reconcile().catch(() => logger.error('agents.listen_failed', {}))
  }
  /** The route ended: cancel what arrived on it. A failure stops the change of receipt. */
  const revoked = () => endAccess('route', 'disabled')
  const sweep = () => {
    if (transport) sync()
    try {
      service.sweep(now())
    } catch {
      logger.error('agents.sweep_failed', {})
      alerter.raise('storage', { level: 'error' })
    }
  }
  const timer = deps.standby ? undefined : setInterval(sweep, 60000)
  timer?.unref()
  let inFlightAcks = 0
  let drained: (() => void) | undefined
  function checkClaims() {
    if (!drained || inFlightAcks) return
    if (storage.read((db) => db.prepare("SELECT 1 FROM agent_outbox WHERE state='claimed' LIMIT 1").get())) return
    drained()
    drained = undefined
  }
  async function close(until = performance.now()) {
    if (deadline) return
    clearInterval(timer)
    service.shutdown()
    if (!on) return
    deadline = until
    if (transport) await changing.catch(() => {})
    const claims = new Promise<void>((resolve) => {
      // Startup cleanup has no drain window. Without the capability no acknowledgement can arrive.
      if (performance.now() >= deadline || (transport && !transport.route())) return resolve()
      drained = resolve
      checkClaims()
    })
    const stopped = new Promise<void>((resolve) => {
      if (!listener?.listening) return resolve()
      // Refuse pipelined requests on sockets still finishing an open wait.
      listener.removeAllListeners('request')
      listener.on('request', (_, res) => res.writeHead(503, { Connection: 'close' }).end())
      listener.close(() => resolve())
    })
    const timeout = setTimeout(
      () => {
        drained?.()
        drained = undefined
        listener?.closeAllConnections()
      },
      Math.max(0, until - performance.now())
    )
    try {
      await Promise.all([claims, stopped])
    } finally {
      clearTimeout(timeout)
    }
  }
  return {
    admin: agents.admin,
    gateway: agents.gateway,
    drain: {
      accepting: () => !!drained && performance.now() < deadline,
      outstanding: (id: string) =>
        storage.read(
          (db) => !!db.prepare("SELECT 1 FROM agent_outbox WHERE state='claimed' AND delivery_id=?").get(id)
        ),
      beginAck() {
        inFlightAcks++
        return () => {
          inFlightAcks--
          checkClaims()
        }
      }
    },
    tools,
    person: on ? (id: string) => storage.read((db) => authority.person(db, id)) : undefined,
    /** Absent answer: the block and its rules stay out of this prompt. */
    prompt: on
      ? (input: TurnInput) => {
          if (!available(input.context)) return undefined
          const a = actor(input.context)
          return a ? service.factsLine(a, input.context.settings['features.agents']?.value === true) : ''
        }
      : undefined,
    listen(container: boolean) {
      host = container ? '0.0.0.0' : '127.0.0.1'
      return reconcile()
    },
    sync,
    revoked,
    close
  }
}
