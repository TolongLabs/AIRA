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
  diskOk: () => boolean
  /** A candidate core starts no sweep. */
  standby?: boolean
  packs: () => PackSet
  gatewayToken?: string
  api?: { client: ModelClient; model: string }
}

export function integrateAgents(deps: Dependencies) {
  const { storage, root, config, now, api, logger, alerter } = deps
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
  let neutralAt = -Infinity
  const runtime: AgentRuntime = {
    root,
    storage,
    now,
    config: config.agents,
    timeZone: config.format.timeZone,
    diskOk: deps.diskOk,
    standby: deps.standby,
    enabledHere: (id) => settings(id)['features.agents']?.value === true,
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
  const { authority, service, listener } = agents
  function actor(context: TurnContext): Actor | null {
    if (!on || context.kind === 'scheduled') return null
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
  const sweep = () => {
    try {
      service.sweep(now())
    } catch {
      logger.error('agents.sweep_failed', {})
      alerter.raise('storage', { level: 'error' })
    }
  }
  const timer = deps.standby ? undefined : setInterval(sweep, 60000)
  timer?.unref()
  let deadline = 0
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
    const claims = new Promise<void>((resolve) => {
      // Startup cleanup has no drain window.
      if (performance.now() >= deadline) return resolve()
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
    prompt: on
      ? (input: TurnInput) => {
          const a = actor(input.context)
          return a ? service.factsLine(a, input.context.settings['features.agents']?.value === true) : ''
        }
      : undefined,
    async listen(container: boolean) {
      if (!listener) return
      await new Promise<void>((resolve, reject) => {
        const fail = (error: Error) => reject(error)
        listener.once('error', fail)
        listener.listen(config.agents.port, container ? '0.0.0.0' : '127.0.0.1', () => {
          listener.off('error', fail)
          resolve()
        })
      })
    },
    close
  }
}
