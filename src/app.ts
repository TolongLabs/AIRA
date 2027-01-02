import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { createCommandChannel } from './access/commands.js'
import { isManagedAddress } from './access/managed.js'
import { isManagedRoute } from './access/route-id.js'
import { type Access, createAccess } from './access/service.js'
import { integrateAgents } from './agents/integration.js'
import { ACTIVATION_REFUSALS, characterRefusal } from './api/chat-activation.js'
import { createSiteApiServer } from './api/server.js'
import { pendingStudioPacks, recoverStudioPacks } from './api/studio-packs.js'
import { loadPacks, type PackSet } from './character/loader.js'
import { previewPack } from './character/preview.js'
import { writeUnavailableLine } from './character/unavailable.js'
import { credentialPurposes, deploymentSettings } from './config/dashboard-settings.js'
import {
  type InstallationMode,
  installationModeFromEnv,
  type RepliesBlocked,
  type StandaloneReadiness
} from './config/installation-mode.js'
import { ConfigError, requireDeployable } from './config/loader.js'
import { createModelStatus } from './config/model-status.js'
import type { Config } from './config/schema.js'
import { createStandaloneModelStore } from './config/standalone-models.js'
import { ensureStandaloneOwnerToken, privateCredentialsDiffer } from './config/standalone-owner.js'
import { createStandaloneSetup } from './config/standalone-setup.js'
import { createConfigStatus } from './config/status.js'
import { expireFeedback } from './feedback/store.js'
import { createFeedbackSync, type FeedbackSync } from './feedback/sync.js'
import { withAttachments } from './format/attachments.js'
import { createReplyCleaner } from './format/clean.js'
import { createFooterLinks } from './format/short-links.js'
import { writeChatFlags } from './gateway/chat-flags.js'
import { createLegacyPhotoAuthority } from './gateway/legacy-photo-authority.js'
import { createManagedGateway, type ManagedGateway } from './gateway/managed.js'
import { discardInterruptedReminders } from './gateway/reminder-scope.js'
import { writeScheduleFile } from './gateway/schedule.js'
import { createGatewayServer } from './gateway/server.js'
import { createStandaloneGateway } from './gateway/standalone.js'
import { VERIFIED_STANDALONE_AGENTS_HELPERS } from './gateway/standalone-agents-pin.js'
import { standaloneReplyChars } from './gateway/standalone-delivery.js'
import { VERIFIED_STANDALONE_PHOTO_HELPERS } from './gateway/standalone-photo-pin.js'
import { gatewayToken } from './gateway/token.js'
import { createPhotoDelivery } from './gateway/web-photo-delivery.js'
import { createPhotoGateway } from './gateway/web-photo-gateway.js'
import {
  createSystemOneClient,
  createSystemOneMemoryJudge,
  createSystemOneMoodJudge,
  createSystemOneTurnJudge,
  modelRecordContext
} from './judge/systemone.js'
import { createSocialSchedule } from './live/social-schedule.js'
import { createAutofetch } from './media/autofetch.js'
import { createGeminiWatcher, type MediaWatcher } from './media/gemini-watcher.js'
import { DEFAULT_MEDIA_LIMITS } from './media/limits.js'
import { createLinkReader } from './media/link-intake.js'
import { createTurnMedia } from './media/turn-media.js'
import { createVideoCompressor } from './media/video-compression.js'
import { createShortDownload } from './media/youtube-short.js'
import { createMemoryPort } from './memory/port.js'
import { presentLabels, recallForTurn } from './memory/recall.js'
import type { MemoryJudge } from './memory/types.js'
import { createMemoryWorker, type MemoryWorker } from './memory/worker.js'
import { createAnthropicClient } from './models/anthropic-client.js'
import { createApiRunner } from './models/api-runner.js'
import { type Breaker, createBreaker } from './models/breaker.js'
import { localRouterClient } from './models/local-router-client.js'
import { createOpenAiClient } from './models/openai-client.js'
import { createRoutedClient, photoResolverEffort } from './models/routed-client.js'
import { addSpend, marksCrossed, spendState } from './models/spend.js'
import { createSubscriptionRunner, withSubscriptionFallback } from './models/subscription-runner.js'
import { createToolServer } from './models/tool-server.js'
import { type ModelClient, ModelError, type ModelResponse } from './models/types.js'
import { createPromptBuilder, loadHarnessRules } from './prompt/builder.js'
import type { MoodJudge } from './prompt/mood.js'
import { readReplySticker, selectReplySticker, withStickers } from './prompt/stickers.js'
import { createLogger, type Logger } from './records/logger.js'
import { createRedactor, secretsFromEnv } from './records/redact.js'
import { prunePrivateText, pruneRecords } from './records/retention.js'
import { endJobRun, recordFailure, recordModelCall, startJobRun } from './records/turn-record.js'
import { okToolsOfTurn } from './records/turn-view.js'
import { renderNote, renderReport } from './render/render.js'
import { reportFormatSchema } from './render/types.js'
import { createResearchOffers, type ReportRenderer } from './research/offer.js'
import { createResearchWorker, type ResearchWorker } from './research/worker.js'
import { ensureChat, ensureSubject, getChat, listChats } from './settings/chats.js'
import { resolveSettings } from './settings/settings.js'
import { enabledMirrorAsset, isDouyinRedirectMediaUrl } from './social/mirror-readers.js'
import { createSocialPostPort } from './social/port.js'
import { ReplyReader } from './social/replies/service.js'
import { sharePendingDownloads } from './social/shared-download.js'
import { findLinkTarget } from './social/urls.js'
import { SocialPostViewer } from './social/viewer.js'
import { isYtDlpAvailable } from './social/yt-dlp.js'
import { archiveAndPrune } from './storage/archive.js'
import type { Storage } from './storage/database.js'
import { createOffsite } from './storage/offsite.js'
import { type SnapshotReason, type SnapshotResult, startSnapshotTimer, takeSnapshot } from './storage/snapshot.js'
import { type DataPaths, startStorage } from './storage/startup.js'
import { admitPhotoIngress } from './storage/web-photo.js'
import { createCommandRouter } from './tools/commands.js'
import { STANDALONE_UNLISTED } from './tools/core/describe.js'
import { registerCoreTools } from './tools/core/index.js'
import { createExaPagePort, createExaSearchPort } from './tools/exa.js'
import { createSerpApiIdentify } from './tools/identify.js'
import { registerLessonTools } from './tools/lessons/index.js'
import { connectMcpServers } from './tools/mcp-client.js'
import { registerOwnerTools } from './tools/owner/index.js'
import { createSerpApiPhotoSearch } from './tools/photo-discovery.js'
import { createFetchPagePort, type ToolPorts } from './tools/ports.js'
import { createToolRegistry, type ToolRegistry } from './tools/registry.js'
import { createTregSearch, createTregWebSearch } from './tools/treg.js'
import { type Alerter, createAlerter } from './turn/alerts.js'
import { type GroupContextInput, keepGroupMessage, pruneGroupContext } from './turn/group-context.js'
import { currentPhotoHistoryLimits } from './turn/photo-window.js'
import { createTurnService, type TurnService } from './turn/pipeline.js'
import type { TurnRunner } from './turn/types.js'
import {
  CredentialsNotSeparate,
  createWhatsAppLink,
  unloadedStartExclusion,
  type WhatsAppLink
} from './whatsapp/link.js'
import { loadBundleRegistry } from './whatsapp/protocol.js'

// The service, put together (docs/trd/system.md). One function builds every part in the start-up order of
// docs/trd/storage.md#start-up-sequence, so the entry point, the tests and the harness run the same core.

/** The names of every secret in .env. Their values are masked in every log line. */
export const SECRET_NAMES = Object.keys(credentialPurposes)

/** How often the memory worker looks for a closed episode or a due job. */
const MEMORY_TICK_MS = 15_000

export interface AppOptions {
  config: Config
  /** Where secrets are read from, by name. */
  env: NodeJS.ProcessEnv
  /** The service process schedules a graceful restart after an accepted standalone activation. */
  onActivationRequested?: () => void
  version?: string
  /** The built site, served under /app/ on the site API's port. */
  siteDir?: string
  /** Optional read-only gateway channel directory JSON for fallback chat names. */
  channelDirectoryPath?: string
  /** The exact config path parsed at start-up. Absent means injected in-memory config with no source file. */
  configPath?: string
  /** When the running config was applied. Defaults to creation time. */
  configAppliedAt?: Date
  logger?: Logger
  /** Model clients to use instead of the configured endpoints: recordings, fakes. */
  clients?: { main?: ModelClient; fallback?: ModelClient }
  /** PDF renderer port. Tests supply a fake. */
  reportRenderer?: ReportRenderer
  /** The mood judge. Absent means rules only. */
  judge?: MoodJudge
  /** The memory judge. Absent means the hosted judge when it is configured, else none: memory admits nothing. */
  memoryJudge?: MemoryJudge
  /** The optional watcher. Explicit image routes can handle still images without it. */
  mediaWatcher?: MediaWatcher
  ports?: Partial<Omit<ToolPorts, 'filesDir'>>
  /** The folder of the packs that ship with the release. */
  repositoryCharactersDir?: string
  harnessRulesPath?: string
  now?: () => Date
  /** Milliseconds that never jump. Only the managed WhatsApp lease reads it. */
  monotonic?: () => number
}

export interface App {
  storage: Storage
  paths: DataPaths
  turns: TurnService
  registry: ToolRegistry
  installationMode: InstallationMode
  /** False while the standalone chatbot has no applied model revision. Legacy mirrors service readiness. */
  chatbotReady: () => boolean
  /** The process invokes this only after both listeners have bound successfully. */
  completeStartup(): void
  failStartup(): void
  /** The memory worker, when passive memory is on. Its timer runs it; a test or an operator may run one tick. */
  memory?: MemoryWorker
  /** The research worker. Its timer runs it; a test or an operator may run one tick. */
  research: ResearchWorker
  feedback: FeedbackSync
  server: Server
  siteServer: Server
  alerter: Alerter
  packs: () => PackSet
  /** Deployment activation readback for the owner dashboard. */
  configStatus: () => import('./config/status.js').ConfigStatusSnapshot
  listen(port: number, host: string): Promise<AddressInfo>
  listenSite(port: number, host: string): Promise<AddressInfo>
  /** Takes one verified snapshot now. */
  snapshot(reason: SnapshotReason): Promise<SnapshotResult>
  /** Writes the default pack's unavailable line for the gateway, if it changed. */
  refreshUnavailableLine(): void
  /** Stops admitting turns, lets running turns finish, stops the timers and closes the database. */
  close(): Promise<void>
}

function modelClient(
  target: Config['llm']['main'],
  key: string | undefined,
  role: string,
  override?: ModelClient,
  effort = target.effort,
  ownerSocket?: string
): ModelClient | undefined {
  if (override) return override
  if (target.provider === 'aira-router') return ownerSocket ? localRouterClient(ownerSocket, effort, target) : undefined
  if (target.model === '' || target.baseUrl === '') return undefined
  if (target.provider !== 'anthropic' && target.provider !== 'openai-compatible') {
    throw new ConfigError(`llm.${role}.provider is "${target.provider}": use "anthropic" or "openai-compatible"`)
  }
  // A role with no key is switched off (docs/trd/models.md#roles). The caller decides whether that stops start-up.
  if (key === undefined || key === '') return undefined
  if (target.provider === 'anthropic') {
    return createAnthropicClient({ baseUrl: target.baseUrl, apiKey: key, effort, prices: target })
  }
  return createOpenAiClient({ baseUrl: target.baseUrl, apiKey: key, effort, prices: target })
}

const CREDENTIALS_EQUAL = 'the standalone private credentials must all differ'

export async function createApp(options: AppOptions): Promise<App> {
  const installationMode = installationModeFromEnv(options.env)
  const standalone = installationMode === 'standalone'
  if (options.config.agents.enabled === 'on') {
    // Standalone always authenticates the adapter, and has its own negotiated capability.
    if (!standalone && options.config.gateway.requireToken !== 'on')
      throw new ConfigError('Agents require gateway.requireToken on.')
    if (!options.config.agents.publicUrl) throw new ConfigError('Agents require an HTTPS agents.publicUrl.')
  }
  if (standalone) requireDeployable(options.config, installationMode)
  // Before anything authenticates with any of them.
  if (standalone && !privateCredentialsDiffer(options.config.storage.path)) throw new ConfigError(CREDENTIALS_EQUAL)
  const standaloneModels = standalone
    ? createStandaloneModelStore(options.config.storage.path, options.config)
    : undefined
  const modelBoot = standaloneModels?.beginBoot()
  const config = modelBoot?.config ?? options.config
  // Standalone never inherits legacy credentials or host service addresses.
  const env = standalone ? (modelBoot?.env ?? {}) : options.env
  const now = options.now ?? (() => new Date())
  const redactor = createRedactor({
    secrets: { ...secretsFromEnv(SECRET_NAMES, options.env), ...secretsFromEnv(SECRET_NAMES, env) }
  })
  const logger = options.logger ?? createLogger({ level: config.log.level, module: 'core', redactor })
  if (redactor.weak.length > 0) logger.warn('records.weak_secret', { keys: redactor.weak })
  // A candidate being verified on the real data (docs/trd/deployment.md#candidate-standby): it serves requests and
  // starts nothing that works on its own. A standalone core has no candidate, so it ignores the flag.
  const standby = !standalone && options.env['AIRA_STANDBY'] === '1'
  if (standby) logger.info('core.standby', {})
  else if (options.env['AIRA_STANDBY'] === '1') logger.warn('core.standby_ignored', { reason: 'standalone' })
  const configStatusHolder = createConfigStatus({
    config,
    ...(!standalone && options.configPath !== undefined ? { configPath: options.configPath } : {}),
    ...(options.configAppliedAt !== undefined ? { appliedAt: options.configAppliedAt } : {}),
    now
  })
  const configStatus = () => configStatusHolder.read()

  // Steps 1 to 4: the data volume, the database, migrations, the recovery pass.
  let alerter = createAlerter({ minGapMs: config.alerts.minGapMs, logger, now })
  // Steps 1 to 4. The disk guard's three levels each alert the operator.
  const started = await startStorage({
    config,
    logger,
    now,
    onDiskAlert: (state) => alerter.raise('storage', { level: state.level, freeMb: state.freeMb }),
    onStorageError: () => alerter.raise('storage', { level: 'error' })
  })
  const { storage, paths } = started
  alerter = createAlerter({
    minGapMs: config.alerts.minGapMs,
    logger,
    storage,
    deliveryFile: join(paths.root, 'alerts.jsonl'),
    now
  })
  const closers: (() => void | Promise<void>)[] = []
  const jobStarts: (() => void)[] = []
  try {
    if (standalone) discardInterruptedReminders(storage, now)
    const standaloneOwnerToken = standalone ? ensureStandaloneOwnerToken(paths.root) : undefined
    const standaloneGateway = standalone
      ? createStandaloneGateway(
          paths.root,
          storage,
          now,
          VERIFIED_STANDALONE_PHOTO_HELPERS,
          VERIFIED_STANDALONE_AGENTS_HELPERS
        )
      : undefined
    const legacyToken = standalone ? undefined : gatewayToken(paths.root, config.gateway.requireToken)
    const legacyPhoto = !standalone ? createLegacyPhotoAuthority(paths.root) : undefined
    const photoRouteStatus = () => legacyPhoto?.status() ?? standaloneGateway?.photoStatus() ?? null
    const currentPhotoRoute = () => photoRouteStatus()?.routeId ?? null
    const photoMimes = (routeId: string): readonly string[] => {
      const route = photoRouteStatus()
      return route?.routeId === routeId ? route.mimes : []
    }
    const legacyStickerReplies = (routeId: string) => {
      const route = legacyPhoto?.status()
      return route?.routeId === routeId && route.stickerReplies === true
    }
    const mayPreparePhoto = (routeId: string, chatId: string, senderId?: string): boolean => {
      if (currentPhotoRoute() !== routeId || (standaloneGateway && !standaloneGateway.canDeliverPhoto(routeId, chatId)))
        return false
      const chat = getChat(storage, chatId)
      if (chat?.status !== 'active') return false
      const settings = resolveSettings(storage, chat)
      const allowed = settings['allowedSenders']?.value
      return (
        settings['features.photos']?.value === true &&
        (senderId === undefined || allowed === 'all' || (Array.isArray(allowed) && allowed.includes(senderId)))
      )
    }
    const photoDelivery = createPhotoDelivery(storage, {
      now,
      filesDir: paths.files,
      currentRoute: currentPhotoRoute,
      photoMimes,
      mayDeliverPhoto: mayPreparePhoto,
      photoHistoryEnabled: (chatId) => {
        const chat = getChat(storage, chatId)
        return (
          !!chat && currentPhotoHistoryLimits(resolveSettings(storage, chat), config.records.windowDays).historyEnabled
        )
      },
      mayDeliverReply: (routeId, chatId, senderId) => {
        if (currentPhotoRoute() !== routeId) return false
        const chat = getChat(storage, chatId)
        if (chat?.status !== 'active') return false
        const allowed = resolveSettings(storage, chat)['allowedSenders']?.value
        return allowed === 'all' || (Array.isArray(allowed) && allowed.includes(senderId))
      },
      replySticker: (routeId, chatId, characterId, stickerId) => {
        if (!legacyStickerReplies(routeId)) return
        const chat = getChat(storage, chatId)
        if (chat?.status !== 'active') return
        const settings = resolveSettings(storage, chat)
        if (settings['expressions']?.value === false || settings['character']?.value !== characterId) return
        const pack = packs().packs.get(characterId)
        return pack ? readReplySticker(pack, stickerId) : undefined
      },
      onSettleError: () => logger.warn('photo.checkpoint_settle_failed'),
      mayDeliverDocument: (routeId, chatId) => {
        if (standaloneGateway) return standaloneGateway.canDeliverPhotoReport(routeId, chatId)
        const chat = getChat(storage, chatId)
        return (
          currentPhotoRoute() === routeId &&
          chat?.status === 'active' &&
          resolveSettings(storage, chat)['features.reports']?.value === true
        )
      }
    })
    closers.push(photoDelivery.closeTimers)

    for (const turnId of started.recovery.interruptedTurns) alerter.raise('turn_interrupted', { turnId })

    recoverStudioPacks({ paths, storage, now }, (id) => alerter.raise('pack_invalid', { pack: id }))

    // Step 5: character packs and bindings. A fault in one pack or one chat disables that pack or chat only.
    const packs = () =>
      loadPacks({
        excluded: pendingStudioPacks(paths),
        repositoryDir: options.repositoryCharactersDir ?? 'characters',
        dataDir: join(paths.root, 'characters')
      })
    const loaded = packs()
    for (const fault of loaded.faults) {
      logger.error('pack.invalid', { pack: fault.id, fault: fault.message })
      alerter.raise('pack_invalid', { pack: fault.id })
    }
    for (const chat of listChats(storage)) {
      if (chat.status !== 'active') continue
      const character = resolveSettings(storage, chat)['character']?.value
      if (typeof character !== 'string' || !loaded.packs.has(character)) {
        logger.error('binding.invalid', {
          chatId: chat.chatId,
          character: typeof character === 'string' ? character : null
        })
        alerter.raise('binding_invalid', { chatId: chat.chatId })
      }
    }

    const mediaModel = config.media.watcher.model
    const mediaKey = env['MEDIA_WATCHER_API_KEY']
    const mediaWatcher =
      standalone && !(mediaModel && mediaKey)
        ? undefined
        : (options.mediaWatcher ??
          (mediaModel !== null && mediaKey ? createGeminiWatcher({ apiKey: mediaKey, model: mediaModel }) : undefined))

    // Models: one loop, one tool set. A fallback changes the model and nothing else.
    const subscription = config.llm.transport === 'subscription'
    const wrapperFallback = config.llm.fallbackTransport === 'subscription'
    type Target = { client: ModelClient; model: string; effort: string; imageInput?: boolean }
    type RoleTargets = { normal: Target; light: Target; deep: Target; resolver: Target }
    const buildRole = (
      targetConfig: Config['llm']['main'],
      key: string | undefined,
      role: string,
      override?: ModelClient
    ): RoleTargets | undefined => {
      const normalClient = modelClient(
        targetConfig,
        key,
        role,
        override,
        targetConfig.effort,
        env.AIRA_OWNER_API_SOCKET
      )
      if (!normalClient) return undefined
      const lightEffort = targetConfig.lightEffort || targetConfig.effort
      const lightClient =
        override || lightEffort === targetConfig.effort
          ? normalClient
          : (modelClient(targetConfig, key, role, undefined, lightEffort, env.AIRA_OWNER_API_SOCKET) as ModelClient)
      const deepEffort = targetConfig.deepEffort !== '' ? targetConfig.deepEffort : targetConfig.effort
      const deepClient =
        override || deepEffort === targetConfig.effort
          ? normalClient
          : (modelClient(targetConfig, key, role, undefined, deepEffort, env.AIRA_OWNER_API_SOCKET) as ModelClient)
      // Only opt in to an effort parameter on compatible endpoints already configured to accept it.
      const resolverEffort = photoResolverEffort(targetConfig)
      const resolverClient =
        override || resolverEffort === targetConfig.effort
          ? normalClient
          : (modelClient(targetConfig, key, role, undefined, resolverEffort, env.AIRA_OWNER_API_SOCKET) as ModelClient)
      if (
        targetConfig.provider !== 'anthropic' &&
        (targetConfig.provider !== 'openai-compatible' || targetConfig.effort === '')
      )
        logger.info('model.resolver_effort_unchanged', { role, provider: targetConfig.provider })
      const imageInput =
        targetConfig.provider === 'anthropic'
          ? (targetConfig.imageInput ?? Boolean(mediaWatcher))
          : targetConfig.provider === 'openai-compatible' && targetConfig.imageInput === true
      return {
        resolver: { client: resolverClient, model: targetConfig.model, effort: resolverEffort },
        normal: { imageInput, client: normalClient, model: targetConfig.model, effort: targetConfig.effort },
        light: { imageInput, client: lightClient, model: targetConfig.model, effort: lightEffort },
        deep: { imageInput, client: deepClient, model: targetConfig.model, effort: deepEffort }
      }
    }
    const mainRole =
      standalone && !modelBoot?.configured
        ? undefined
        : buildRole(config.llm.main, env['LLM_API_KEY'], 'main', options.clients?.main)
    if (!mainRole && !subscription && (!standalone || modelBoot?.configured)) {
      throw new ConfigError('llm.main needs a model, a baseUrl and LLM_API_KEY in the environment')
    }
    const fallbackRole =
      wrapperFallback || (standalone && !env.LLM_FALLBACK_API_KEY)
        ? undefined
        : buildRole(config.llm.fallback, env['LLM_FALLBACK_API_KEY'], 'fallback', options.clients?.fallback)
    for (const [role, target] of [
      ['main', mainRole],
      ['fallback', fallbackRole]
    ] as const) {
      if (!standalone && !target && config.llm[role].model !== '')
        logger.warn('model_role.off', { role, reason: 'no_key' })
    }
    const breaker = createBreaker({
      breakerMs: config.llm.breakerMs,
      now,
      onOpen: (role) => alerter.raise('breaker_open', { role })
    })
    const limits = { maxCallsPerTurn: config.tools.maxCallsPerTurn, timeBudgetMs: config.tools.timeBudgetMs }
    /** Every counted call passes here before its cost is added, so whichever call crosses a mark raises the alert. */
    const alertSpend = (costUsd = 0): void => {
      for (const threshold of marksCrossed(storage, config.llm.monthlyBudgetUsd, costUsd, now)) {
        alerter.raise('spend', { threshold })
      }
    }
    /** The API runner on one model, with an optional second model behind it. */
    const apiRunner = (first: RoleTargets, second: RoleTargets | undefined, roleBreaker: Breaker): TurnRunner =>
      createApiRunner({
        clientFor: ({
          onCall,
          onSpendError,
          effortRoute,
          pin,
          deadline,
          beforeRetry,
          phase,
          validateResolutionText,
          forcedTool,
          vision
        }) =>
          createRoutedClient({
            main: phase === 'photo-resolve' ? first.resolver : first[effortRoute],
            fallback: second ? (phase === 'photo-resolve' ? second.resolver : second[effortRoute]) : undefined,
            phase,
            validateResolutionText,
            forcedTool,
            vision,
            maxRetries: phase === 'photo-resolve' ? 0 : undefined,
            ...(pin ? { pin } : {}),
            deadline,
            beforeRetry,
            retainFallback: phase !== 'photo-resolve' && beforeRetry !== undefined,
            config,
            breaker: roleBreaker,
            storage,
            transport: 'api',
            onCall: (call) => {
              onCall(call)
              alertSpend(call.costUsd)
            },
            onSpendError,
            onAuthFailure: (role) => alerter.raise('model_auth', { role }),
            now
          }),
        model: first.normal.model,
        limits,
        now
      })

    let runner: TurnRunner
    let fallbackBreaker: Breaker | undefined
    /** Guards the turn dependency while the standalone chatbot is inactive. The gateway refuses turns first. */
    const inertRunner: TurnRunner = {
      run: async () => {
        throw new Error('model_setup_required: the chatbot is inactive')
      }
    }
    if (standalone && !mainRole) {
      runner = inertRunner
    } else if (!subscription && !wrapperFallback) {
      runner = apiRunner(mainRole as RoleTargets, fallbackRole, breaker)
    } else {
      // The program on the host runs the loop and calls the tools through the core's tool server. The fallback
      // model answers on the API runner, with its own breaker: the two limits it guards are different accounts.
      const runnerToken = env['RUNNER_TOKEN']
      if (!runnerToken || runnerToken.length < 16)
        throw new ConfigError('RUNNER_TOKEN must contain at least 16 characters for subscription transport')
      const toolServer = createToolServer({ limits, logger: logger.child({ module: 'tool_server' }), now })
      await toolServer.listen(config.llm.subscription.toolServerPort)
      closers.push(() => toolServer.close())
      fallbackBreaker = fallbackRole ? createBreaker({ breakerMs: config.llm.breakerMs, now }) : undefined
      const wrapperRole = wrapperFallback ? 'fallback' : 'main'
      const wrapper = createSubscriptionRunner({
        role: wrapperRole,
        subscription: config.llm.subscription,
        model: config.llm[wrapperRole].model,
        effort: config.llm[wrapperRole].effort,
        lightEffort: config.llm[wrapperRole].lightEffort,
        deepEffort: config.llm[wrapperRole].deepEffort,
        runnerToken,
        toolServer,
        breaker,
        fallback: fallbackRole && fallbackBreaker ? apiRunner(fallbackRole, undefined, fallbackBreaker) : undefined,
        onAuthFailure: (role) => alerter.raise('model_auth', { role }),
        logger: logger.child({ module: 'subscription' }),
        now
      })
      runner = wrapperFallback
        ? withSubscriptionFallback(apiRunner(mainRole as RoleTargets, undefined, breaker), wrapper)
        : wrapper
    }
    // Memory extraction needs a model behind a key: the main one, or on the subscription transport the fallback.
    // Standalone stays inactive in this packet, so no extraction target is built from inherited credentials.
    const extractionTarget = standalone ? undefined : (mainRole?.normal ?? fallbackRole?.normal)

    // The hosted judge, when its model and key are set. Without it the mood comes from rules and memory admits nothing.
    // Standalone inactive builds no judge from inherited credentials.
    const judgeKey = env['TYPESAFE_API_KEY']
    const hosted =
      config.judge.model !== '' && judgeKey
        ? createSystemOneClient({
            apiKey: judgeKey,
            model: config.judge.model,
            now,
            onCall: (call) => {
              storage.tx((db) => {
                recordModelCall(db, { ...call, role: 'judge', transport: 'api', attempt: 1 })
                if (call.failureKind)
                  recordFailure(
                    db,
                    {
                      turnId: call.turnId,
                      jobId: call.jobId,
                      stage: 'judge',
                      kind: 'judge_unavailable',
                      error: new Error(`judge request failed: ${call.failureKind}`),
                      handledBy: 'judge_fallback'
                    },
                    redactor,
                    now
                  )
              })
              if (call.failureKind)
                logger.warn('judge.unavailable', { ...modelRecordContext.getStore(), kind: call.failureKind })
              if (call.failureKind === 'auth') alerter.raise('model_auth', { role: 'judge' })
            }
          })
        : undefined
    const moodJudge = standalone
      ? undefined
      : (options.judge ?? (hosted ? createSystemOneMoodJudge(hosted) : undefined))
    // The one-call turn judge replaces the mood judge in the builder; an injected mood judge keeps today's path.
    const turnJudge = standalone || options.judge ? undefined : hosted ? createSystemOneTurnJudge(hosted) : undefined
    const memoryJudge = standalone
      ? undefined
      : (options.memoryJudge ?? (hosted ? createSystemOneMemoryJudge(hosted) : undefined))

    // Tools: one registry. The prompt text about tools and the cleaner's name list come from it.
    // The gateway's schedule fires reminders from the wanted-jobs file (docs/trd/system.md#scheduled-turns). It is
    // written at start-up, which is the reminders' start-up reconciliation, and after every change.
    const schedule = {
      sync: () => {
        if (!standalone && !standby) writeScheduleFile(storage, paths.root, now)
      }
    }
    if (!standalone && !standby)
      logger.info('schedule.written', { reminders: writeScheduleFile(storage, paths.root, now) })
    pruneGroupContext(storage, standalone)
    const syncChatFlags = () => {
      if (!standby) writeChatFlags(storage, paths.root, packs)
    }
    syncChatFlags()
    const registry = createToolRegistry({ storage, config, logger: logger.child({ module: 'tools' }), redactor, now })
    const exaKey = env['EXA_API_KEY']
    const serpKey = env['SERPAPI_API_KEY']
    const tregToken = env['TREG_TOKEN']?.trim()
    const { privacy, tregCooldownSeconds } = config.search
    const tregOptions = { privacy, cooldownSeconds: tregCooldownSeconds }
    const discovery = config.social.discovery === 'treg'
    if (discovery && !tregToken && !options.ports?.socialSearch)
      logger.warn('social.discovery_off', { reason: 'no_key' })
    const fallback = config.search.fallback === 'treg'
    if (fallback && !tregToken) logger.warn('search.fallback_off', { reason: 'no_key' })
    // An injected search port is a complete offline seam unless its own photo port is supplied.
    const photoSearch =
      options.ports?.photoSearch ??
      (!options.ports?.search && typeof serpKey === 'string' && serpKey.trim()
        ? createSerpApiPhotoSearch({ apiKey: serpKey, privacy })
        : undefined)
    let search = options.ports?.search
    if (!search && config.search.provider === 'exa') {
      if (typeof exaKey === 'string' && exaKey.length > 0) {
        search = createExaSearchPort({ apiKey: exaKey, privacy })
      } else {
        logger.warn('search.off', { reason: 'no_key' })
      }
    }
    // read_page goes through Exa when search does, so pages that refuse plain fetches still read.
    const plainPage = createFetchPagePort({ maxChars: config.search.pageMaxChars })
    const page =
      config.search.provider === 'exa' && typeof exaKey === 'string' && exaKey.length > 0
        ? createExaPagePort({ apiKey: exaKey, fallback: plainPage, maxChars: config.search.pageMaxChars })
        : plainPage
    const socialLog = logger.child({ module: 'social' })
    const apifyToken = env['APIFY_API_TOKEN']?.trim() || env['APIFY_API_KEY']?.trim() || undefined
    for (const platform of ['rednote', 'douyin', 'linkedin'] as const) {
      if (config.social.mirrors[platform] !== 'off' && !apifyToken) {
        logger.warn('social.mirror_off', { platform, reason: 'no_key' })
      }
    }
    const socialMirrors = { ...config.social.mirrors, ...(apifyToken ? { apifyToken } : {}) }
    const viewer = new SocialPostViewer(
      { ...config.social, mirrors: socialMirrors },
      { logger, onUnrecognisedLayout: (detail) => alerter.raise('social_layout', detail) }
    )
    const replyReader = new ReplyReader(config.social, { logger, youtubeApiKey: () => env['YOUTUBE_API_KEY'] })
    const extractorAvailable = await isYtDlpAvailable(config.social.ytDlpPath)
    viewer.setYtDlpAvailable(extractorAvailable)
    replyReader.setYtDlpAvailable(extractorAvailable)
    if (!extractorAvailable) logger.warn('social.extractor_off', { platform: 'yt-dlp', reason: 'binary_missing' })
    if (!standby && config.social.check.enabled) {
      const settings = { ...config.social, mirrors: socialMirrors }
      const check = createSocialSchedule({ storage, settings, extractorAvailable, alerter, logger, redactor, now })
      jobStarts.push(check.start)
      closers.push(check.stop)
    }
    const hostDataDir = config.gateway.hostDataDir === '' ? paths.root : config.gateway.hostDataDir
    // Social downloads keep user agent and referrer on the asset origin and carry no cookies.
    const compressVideo = createVideoCompressor()
    const socialAssetDownload = sharePendingDownloads(
      createFetchPagePort({
        sameOriginCookieless: true,
        ...(apifyToken ? { apifyToken } : {})
      }).download
    )
    // Other social media files may redirect to a CDN on another origin; they still carry no cookies.
    const socialMediaDownload = sharePendingDownloads(createFetchPagePort({ cookieless: true }).download)
    const downloadShort = createShortDownload(config.social.ytDlpPath)
    const autofetch = createAutofetch({
      downloadShort,
      mirrors: socialMirrors,
      compressVideo,
      storage,
      viewer,
      download: (url, signal, maxBytes, headers, rangeBytes) =>
        isDouyinRedirectMediaUrl(url)
          ? socialMediaDownload(url, signal, maxBytes, headers)
          : socialAssetDownload(url, signal, maxBytes, headers, rangeBytes),
      cacheDir: join(paths.cache, 'autofetch'),
      hostCacheDir: join(hostDataDir, 'cache', 'autofetch'),
      logger: logger.child({ module: 'autofetch' }),
      now,
      // The turn service is made below; a notice runs only after start-up, when it exists.
      notice: (request) => turns.handleMediaNotice?.(request) ?? Promise.resolve(null)
    })
    const research = createResearchOffers({
      storage,
      filesDir: paths.files,
      hostDataDir,
      renderer: options.reportRenderer ?? ((doc, format) => renderReport(doc, format, config.render ?? {})),
      format: config.render?.report ?? reportFormatSchema.parse({}),
      offerMinutes: config.research.offerMinutes,
      now
    })
    const worker = createResearchWorker({
      storage,
      config,
      search: search ?? {
        search: async () => {
          throw new Error('search_unavailable')
        }
      },
      page: options.ports?.page ?? page,
      schedule,
      logger,
      redactor,
      now,
      client: (jobId) => ({
        async call(request, signal) {
          if (!extractionTarget) throw new Error('research_model_unavailable')
          const startedAt = now()
          // One provider call per step: retries here would exceed research's three-call budget.
          let response: ModelResponse
          try {
            response = await extractionTarget.client.call({ ...request, model: extractionTarget.model }, signal)
          } catch (error) {
            storage.tx((db) =>
              recordModelCall(db, {
                jobId,
                role: 'main',
                model: extractionTarget.model,
                transport: 'api',
                effort: extractionTarget.effort,
                attempt: 1,
                startedAt,
                durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
                failureKind: error instanceof ModelError ? error.kind : 'transient'
              })
            )
            throw error
          }
          alertSpend(response.costUsd)
          storage.tx((db) => {
            addSpend(
              db,
              {
                role: 'main',
                counted: true,
                costUsd: response.costUsd,
                inputTokens: response.usage.inputTokens,
                outputTokens: response.usage.outputTokens
              },
              now
            )
            recordModelCall(db, {
              jobId,
              role: 'main',
              model: response.model,
              transport: 'api',
              effort: extractionTarget.effort,
              attempt: 1,
              startedAt,
              durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
              inputTokens: response.usage.inputTokens,
              outputTokens: response.usage.outputTokens,
              cachedTokens: response.usage.cachedTokens,
              costUsd: response.costUsd
            })
          })
          return response
        }
      })
    })
    // No background model work while the standalone chatbot is inactive.
    if (!standalone && !standby) {
      let stop: (() => unknown) | undefined
      closers.push(async () => void (await stop?.()))
      jobStarts.push(() => {
        stop = worker.start(1000)
      })
    }
    // Standalone builds the service when it is on, and while old files still need their sweep.
    const agentsOn = config.agents.enabled === 'on'
    const agentsHeld = () => agentsOn && standaloneGateway?.agentsHeld() === true
    const agents =
      standalone && !agentsOn && !existsSync(join(paths.root, 'agents'))
        ? undefined
        : integrateAgents({
            storage,
            root: paths.root,
            now,
            config,
            logger,
            alerter,
            packs,
            alertSpend,
            gatewayToken: standaloneGateway?.gatewayToken ?? legacyToken,
            diskOk: () => started.diskGuard.state().level === 'ok',
            standby,
            api: mainRole?.normal,
            ...(standaloneGateway
              ? {
                  transport: {
                    held: standaloneGateway.agentsHeld,
                    route: () => standaloneGateway.agentsStatus()?.routeId ?? null,
                    heal: standaloneGateway.healAgents
                  }
                }
              : {})
          })
    if (agents) {
      closers.push(agents.close)
      if (standaloneGateway) {
        standaloneGateway.onAgents({ changed: agents.sync, revoked: agents.revoked })
        closers.push(standaloneGateway.stopAgentsLease)
        agents.sync()
      }
    }
    registerCoreTools(
      registry,
      {
        research,
        noteRenderer: (doc, format) => renderNote(doc, format, config.render ?? {}),
        reportFormat: config.render?.report ?? reportFormatSchema.parse({}),
        post: createSocialPostPort(viewer, replyReader),
        memory: createMemoryPort({
          storage,
          judge: memoryJudge,
          verifyThreshold: config.judge.memoryVerify,
          timeoutMs: config.judge.timeoutMs,
          excludeAbandonedPortable: standalone
        }),
        // The plain reader refuses private addresses, also after a redirect; the Exa reader falls back to it.
        page,
        searchPage:
          options.ports?.page ?? createFetchPagePort({ preserveLines: true, maxChars: config.search.pageMaxChars }),
        schedule,
        ...(search ? { search } : {}),
        ...(fallback && search && !options.ports?.search && tregToken
          ? { searchFallback: createTregWebSearch(tregToken, fetch, tregOptions) }
          : {}),
        ...(discovery && tregToken ? { socialSearch: createTregSearch(tregToken, fetch, tregOptions) } : {}),
        ...(photoSearch ? { photoSearch } : {}),
        ...options.ports,
        filesDir: paths.files
      },
      {
        agents: agents?.tools,
        feedback: config.feedback,
        searchDepth: config.search.depth,
        standaloneTextOnly: standalone,
        list: {
          // Served only by the legacy gateway, the host owner service or tools standalone never registers.
          ...(standalone ? { unsupported: STANDALONE_UNLISTED } : {}),
          ready: (key, context) => {
            if (key === 'features.agents')
              return !!agents?.tools && (!standaloneGateway || (agentsHeld() && context.chat.type === 'dm'))
            // Research searches too: with no search key every job fails for want of sources.
            if (key === 'features.search' || key === 'features.research') return Boolean(search)
            // The photo search key serves only a native photo route; elsewhere send_photo needs image search.
            if (key === 'features.photos') return Boolean(search?.images || (photoSearch && photoRouteStatus()))
            if (key !== 'features.media') return true
            if (!mediaReadyNow()) return false
            return !standaloneGateway || standaloneGateway.canReceiveMedia(context.typedRouteId, context.chat.chatId)
          }
        },
        ...(standaloneGateway
          ? {
              standaloneReportPermission: (context) =>
                context.delivery.kind === 'reply' &&
                (standaloneGateway.canDeliverDocument(context.typedRouteId, context.chat.chatId) ||
                  standaloneGateway.canDeliverPhotoReport(context.typedRouteId, context.chat.chatId)),
              standalonePhotoPermission: (context) => {
                const photo = standaloneGateway.photoStatus()
                const parent = standaloneGateway.status()
                return (
                  !!photo &&
                  context.delivery.kind === 'reply' &&
                  (context.typedRouteId === photo.routeId ||
                    (parent.state === 'connected' &&
                      parent.protocolVersion === 2 &&
                      context.typedRouteId === parent.routeId))
                )
              },
              standaloneReminderScope: (context) =>
                context.delivery.kind === 'reply'
                  ? standaloneGateway.reminderScopeFor(context.typedRouteId, context.chat.chatId)
                  : null
            }
          : {}),
        ...(serpKey
          ? {
              identify: {
                port: createSerpApiIdentify({ apiKey: serpKey }),
                gatewayDirs: config.media.gatewayDirs,
                maxUploadBytes: config.identify.maxUploadBytes,
                timeoutMs: config.identify.timeoutMs
              }
            }
          : {})
      }
    )
    const feedback = createFeedbackSync({
      storage,
      url: env['FEEDBACK_SYNC_URL'] ?? '',
      secret: env['FEEDBACK_SYNC_SECRET'] ?? '',
      enabled: () =>
        Boolean(config.feedback.formUrl && config.feedback.referenceEntryId) &&
        listChats(storage).some((chat) => resolveSettings(storage, chat)['features.feedback']?.value === true),
      redactor,
      logger,
      now,
      onFailure: () => alerter.raise('feedback_sync_failed', {})
    })
    if (!standby) {
      closers.push(feedback.start(config.feedback.pollMinutes * 60_000))
      void feedback.tick()
    }
    // The lessons and library tools, behind `features.lessons`.
    // No lyrics provider is built, so the lyrics tools stay hidden.
    if (!standalone) registerLessonTools(registry, { ...options.ports, filesDir: paths.files })
    // Host-dependent tools are not a supported standalone capability.
    if (!standalone) registerOwnerTools(registry, config.owner)
    // External tool servers (docs/trd/tools.md#external-tool-servers). None is configured at launch.
    if (!standalone && config.mcp.servers.length > 0) {
      const mcp = await connectMcpServers(config.mcp.servers, registry, logger)
      closers.push(() => mcp.close())
    }

    const harnessRules = loadHarnessRules(options.harnessRulesPath)
    const prompt = createPromptBuilder({
      agents: agents?.prompt,
      agentsDirectOnly: standalone,
      storage,
      config,
      harnessRules,
      judge: moodJudge,
      turnJudge,
      judgeAllowed: () => spendState(storage, config.llm.monthlyBudgetUsd, now).backgroundAllowed,
      recall: (input) =>
        recallForTurn(storage, {
          chatId: input.context.chat.chatId,
          present: presentLabels(input.window, input.context.chat.type === 'group'),
          queryTexts: input.pending.map((message) => message.content),
          tokenBudget: config.memory.recallTokenBudget,
          now
        }),
      toolRules: (context) => registry.rulesText(context),
      now
    })
    // Stickers follow the text. PDF reports follow the sticker.
    const textCleaner = createReplyCleaner(
      config,
      () => registry.toolNames(),
      (turnId) => okToolsOfTurn(storage, turnId),
      (turnId) => registry.takeSources(turnId)
    )
    const cleaner = standalone
      ? textCleaner
      : withStickers(withAttachments(textCleaner, { storage, hostDataDir }), { storage, hostDataDir, now })

    const imageReader = (!subscription && mainRole?.normal.imageInput) || fallbackRole?.normal.imageInput
    const mediaReadyNow = (kind?: string) =>
      activationCommitted && Boolean(mediaWatcher || (imageReader && (kind === undefined || kind === 'image')))
    if (!mediaWatcher && !imageReader) logger.warn('media.off', { reason: mediaModel === null ? 'no_model' : 'no_key' })
    else if (config.media.gatewayDirs.length === 0) logger.warn('media.no_gateway_dirs', {})
    for (const dir of config.media.gatewayDirs) {
      if (!existsSync(dir.container)) logger.warn('media.dir_missing', { container: dir.container })
    }

    const footerLinks = createFooterLinks(config.links, env['LINKS_SECRET'])
    const turns = createTurnService({
      agentPerson: agents?.person,
      contextChaining: !standalone,
      storage,
      research,
      config,
      logger,
      redactor,
      packs,
      runner,
      prompt,
      cleaner,
      ...(standalone ? { replyLength: standaloneReplyChars } : {}),
      nativePhotos: {
        delivery: photoDelivery,
        currentRoute: currentPhotoRoute,
        nativeOnly: () => !!(legacyPhoto?.selected() || standaloneGateway?.photoSelected()),
        mayPrepare: mayPreparePhoto,
        mimes: photoMimes,
        cleaner: textCleaner,
        selectSticker: (routeId, context, built) =>
          legacyStickerReplies(routeId)
            ? selectReplySticker({ context, built }, { storage, hostDataDir, now })
            : undefined
      },
      ...(footerLinks ? { footerLinks } : {}),
      ...(standalone
        ? {
            // Asked only during turns, long after the managed gateway below exists.
            mayRunRoute: (routeId: string, chatId: string, grantEpoch: number | undefined) =>
              !isManagedRoute(routeId) || managed?.mayRun(chatId, routeId, grantEpoch) === true
          }
        : {}),
      alerter,
      tools: registry,
      commands: createCommandRouter(registry, { timeZone: config.format.timeZone }),
      ...(standaloneGateway
        ? {
            mayReadPortableMedia: (routeId, chatId) =>
              mediaReadyNow() && standaloneGateway.canReceiveMedia(routeId, chatId),
            mayRunPortableReminder: (scope, chatId) =>
              activationCommitted && Boolean(modelBoot?.configured) && standaloneGateway.mayRunReminder(scope, chatId)
          }
        : {}),
      ...(imageReader
        ? {
            imageReader: {
              ...(mediaWatcher ? { watcher: mediaWatcher } : {}),
              model: mediaModel ?? '',
              timeoutMs: config.media.timeoutMs
            }
          }
        : {}),
      media: createTurnMedia({
        ...(mediaWatcher ? { watcher: mediaWatcher } : {}),
        ...(!standalone
          ? {
              links: createLinkReader({
                downloadShort,
                compressVideo,
                viewer,
                findTarget: (text) => findLinkTarget([text], (entry) => socialLog.info('social.unknown_host', entry)),
                ...(mediaWatcher ? { watcher: mediaWatcher } : {}),
                download: (url, signal, maxBytes, headers, rangeBytes, source) =>
                  enabledMirrorAsset(url, source, socialMirrors) && !isDouyinRedirectMediaUrl(url)
                    ? socialAssetDownload(url, signal, maxBytes, headers, rangeBytes)
                    : socialMediaDownload(url, signal, maxBytes, headers),
                model: mediaModel ?? '',
                limits: {
                  ...DEFAULT_MEDIA_LIMITS,
                  maxVideoSeconds: config.media.maxVideoSeconds,
                  maxLinkVideoSeconds: config.media.maxLinkVideoSeconds,
                  linkWatchMs: config.media.linkWatchMs,
                  linkSegmentSeconds: config.media.linkSegmentSeconds,
                  linkFirstSegmentSeconds: config.media.linkFirstSegmentSeconds,
                  maxLinkSegments: config.media.maxLinkSegments,
                  linkFps: config.media.linkFps
                },
                logger,
                now
              })
            }
          : {}),
        model: mediaModel ?? '',
        limits: { ...DEFAULT_MEDIA_LIMITS, maxVideoSeconds: config.media.maxVideoSeconds },
        gatewayDirs: config.media.gatewayDirs,
        timeoutMs: config.media.timeoutMs,
        now
      }),
      hooks: { spendAllows: () => spendState(storage, config.llm.monthlyBudgetUsd, now).repliesAllowed },
      onScheduleChange: () => {
        try {
          schedule.sync()
        } catch (error) {
          logger.warn('schedule.write_failed', { error })
        }
      },
      now
    })

    // Memory extraction (docs/trd/memory.md#write-path): background work, one job at a time.
    let memory: MemoryWorker | undefined
    if (config.memory.enabled === 'on' && !extractionTarget) {
      logger.warn('memory.no_extraction_model', {})
    } else if (config.memory.enabled === 'on' && extractionTarget) {
      const memoryWorker = createMemoryWorker({
        storage,
        config,
        client: createRoutedClient({
          main: extractionTarget,
          fallback: extractionTarget === mainRole?.normal ? fallbackRole?.normal : undefined,
          config,
          breaker,
          storage,
          transport: 'api',
          onCall: (call) => {
            alertSpend(call.costUsd)
            storage.tx((db) =>
              recordModelCall(db, {
                jobId: modelRecordContext.getStore()?.jobId,
                role: call.role,
                model: call.model,
                transport: call.transport,
                attempt: call.attempt,
                startedAt: call.startedAt,
                durationMs: call.durationMs,
                inputTokens: call.usage?.inputTokens,
                outputTokens: call.usage?.outputTokens,
                cachedTokens: call.usage?.cachedTokens,
                costUsd: call.costUsd,
                failureKind: call.failureKind
              })
            )
          },
          onAuthFailure: (role) => alerter.raise('model_auth', { role }),
          now
        }),
        judge: memoryJudge,
        redactor,
        logger: logger.child({ module: 'memory' }),
        alerter,
        paused: () => started.diskGuard.state().paused.memoryExtraction,
        now
      })
      memory = memoryWorker
      if (!standby) {
        let stop: (() => unknown) | undefined
        closers.push(async () => void (await stop?.()))
        jobStarts.push(() => {
          stop = memoryWorker.start(MEMORY_TICK_MS)
        })
      }
    }

    // The gateway's failure helper reads the default pack's unavailable line from the data volume.
    let writtenLine: string | undefined
    const refreshUnavailableLine = (): void => {
      if (standby) return
      try {
        const id = storage.read((db): string | undefined => {
          const row = db.prepare("SELECT value FROM setting WHERE level = 'global' AND key = 'character'")
          return row.pluck().get() as string | undefined
        })
        const pack = id === undefined ? undefined : packs().packs.get(JSON.parse(id) as string)
        if (!pack || pack.lines.unavailable === writtenLine) return
        writeUnavailableLine(paths.root, pack)
        writtenLine = pack.lines.unavailable
      } catch (error) {
        logger.error('gateway.unavailable_line_failed', { error })
      }
    }
    refreshUnavailableLine()

    const storageFault = (kind: 'backup_failed' | 'storage_error', error: unknown, recorded = false): void => {
      logger.error(`storage.${kind}`, { error })
      alerter.raise('storage', { failureKind: kind })
      if (!recorded) {
        try {
          storage.tx((db) =>
            recordFailure(db, { stage: 'storage', kind, error, handledBy: 'background' }, redactor, now)
          )
        } catch (recordError) {
          logger.error('storage.failure_record_failed', { error: recordError })
        }
      }
    }
    const stopDiskGuard = started.diskGuard.start(config.storage.checkEveryMin * 60_000, (error) =>
      storageFault('storage_error', error)
    )
    const offsite = createOffsite({ config, env, storage, alerter, logger, now })
    const startSnapshots = () =>
      startSnapshotTimer(storage, paths.snapshots, {
        everyMin: config.backup.everyMin,
        keepDays: config.backup.keepDays,
        now,
        redactor,
        onError: (error) => storageFault('backup_failed', error, true),
        onResult: (result) => {
          if (result.state === 'verified') logger.info('storage.snapshot', { file: result.file })
        },
        onVerified: (file) => offsite.ship(file)
      })
    let retentionRunning: Promise<void> | undefined
    const checkRetention = (): Promise<void> => {
      if (retentionRunning) return retentionRunning
      const last = storage.read((db) =>
        db
          .prepare(
            "SELECT ended_at FROM job_run WHERE kind = 'retention' AND outcome = 'ok' ORDER BY ended_at DESC LIMIT 1"
          )
          .pluck()
          .get()
      ) as string | undefined
      if (last && now().getTime() - Date.parse(last) < 86_400_000) return Promise.resolve()
      retentionRunning = (async () => {
        const jobId = randomUUID()
        const runId = storage.tx((db) => startJobRun(db, { kind: 'retention', jobId }, now))
        let outcome = 'failed'
        let counts: Record<string, number> | undefined
        let feedbackExpired = 0
        try {
          // One clock for the whole attempt, so the second pass removes no private row that the first one kept.
          const at = now()
          feedbackExpired = storage.tx((db) => expireFeedback(db, at.toISOString()))
          // Private text goes first and on its own: a paused or failed archive must not keep it.
          counts = storage.tx((db) => prunePrivateText(db, config.records, at))
          // Always, so that an attempt after a failed rewrite puts the schedule right.
          schedule.sync()
          const result =
            config.archive.enabled === 'on'
              ? (
                  await archiveAndPrune(storage, {
                    archiveDir: paths.archive,
                    config: config.records,
                    enabled: !started.diskGuard.state().paused.archive,
                    now: () => at
                  })
                )?.retention
              : pruneRecords(storage, config.records, { now: () => at })
          if (result) {
            for (const [table, count] of Object.entries(result.counts)) counts[table] = (counts[table] ?? 0) + count
            // Pruning also writes a success receipt. Keep the attempt opened before work as the single run.
            storage.tx((db) => db.prepare('DELETE FROM job_run WHERE id = ?').run(result.jobRunId))
            outcome = 'ok'
          } else outcome = 'paused'
        } catch (error) {
          logger.error('storage.retention_failed', { jobId, error })
          storage.tx((db) =>
            recordFailure(
              db,
              {
                jobId,
                stage: 'retention',
                kind: 'storage_error',
                error,
                handledBy: 'retention'
              },
              redactor,
              now
            )
          )
        } finally {
          counts = { ...counts, feedback_expired: feedbackExpired }
          storage.tx((db) => endJobRun(db, runId, { outcome, counts }, now))
        }
      })()
        .catch((error: unknown) => storageFault('storage_error', error))
        .finally(() => {
          retentionRunning = undefined
        })
      return retentionRunning
    }
    closers.push(stopDiskGuard)
    if (!standby) {
      closers.push(startSnapshots(), offsite.start())
      await checkRetention()
      const retention = setInterval(() => void checkRetention(), 3_600_000)
      retention.unref()
      closers.push(async () => {
        clearInterval(retention)
        await retentionRunning
      })
    }

    // Step 6: report ready. Service readiness is independent of chatbot readiness in standalone mode
    // (docs/trd/system.md#standalone-service-readiness): health reports ready while turns stay refused.
    let serviceReady = true
    let activationCommitted = !modelBoot?.claimed
    const standaloneSetup = standaloneGateway
      ? createStandaloneSetup({
          dataRoot: paths.root,
          storage,
          packs,
          modelRuns: () => Boolean(modelBoot?.configured) && activationCommitted,
          routeConnected: () => standaloneGateway.status().state === 'connected',
          runtimeReady: () => whatsapp?.view().state === 'ready',
          logger: logger.child({ module: 'setup' }),
          now
        })
      : undefined
    const completeStartup = (): void => {
      if (standaloneModels && modelBoot?.claimed && modelBoot.revision && !activationCommitted) {
        standaloneModels.completeActivation(modelBoot.revision)
        activationCommitted = true
      }
      // A job worker leases only after the ports are open, so a start that never got there uses up no attempt.
      if (serviceReady) for (const start of jobStarts.splice(0)) start()
      // Only a committed activation may decide the permanent first-run record.
      if (activationCommitted) standaloneSetup?.seed()
    }
    const failStartup = (): void => {
      if (standaloneModels && modelBoot?.claimed && modelBoot.revision && !activationCommitted)
        standaloneModels.failActivation(modelBoot.revision)
    }
    let whatsapp: WhatsAppLink | undefined
    let whatsappUnloadedStart: (() => boolean) | undefined
    let access: Access | undefined
    let managed: ManagedGateway | undefined
    const commands = createCommandChannel()
    if (standalone) {
      // Before the link: a binding that it ends while it starts must find the grants to revoke.
      try {
        access = createAccess({
          storage,
          dataRoot: paths.root,
          now,
          binding: () => whatsapp?.binding(),
          runtime: commands.runtime,
          checkCharacter: (character, revision) => {
            const code = characterRefusal(packs().packs.get(character), revision)
            return code && { status: ACTIVATION_REFUSALS[code], code }
          },
          cancelTurn: (chatId) => turns.cancel(chatId),
          logger: logger.child({ module: 'access' })
        })
      } catch {
        // Damaged access state closes managed chats only. The error can quote a row, so it is not logged.
        logger.error('access.state_unavailable')
      }
      try {
        whatsapp = createWhatsAppLink({
          dataRoot: paths.root,
          bundleId: loadBundleRegistry().id,
          buildSha: options.env.AIRA_BUILD_SHA ?? 'unknown',
          now,
          monotonic: options.monotonic,
          hermesActive: () => standaloneGateway!.status().state !== 'disconnected',
          onBindingInvalidated: (binding) => {
            // Without the store the grants cannot end, so the link stays closed.
            if (!access) throw new Error('access state unavailable')
            access.revokeBinding(binding)
          },
          access: () => ({
            grants: (access?.grants() ?? []).map(({ kind, address, lid, epoch, cutoff }) => ({
              ...(kind === 'group' ? { kind, address, lid: null } : { kind, address, lid }),
              epoch,
              cutoff
            })),
            commands: commands.pending()
          })
        })
      } catch (error) {
        if (error instanceof CredentialsNotSeparate) throw new ConfigError(CREDENTIALS_EQUAL)
        // Damaged private state closes WhatsApp only. The error can quote the file, so it is not logged.
        logger.error('whatsapp.state_unavailable')
        whatsappUnloadedStart = unloadedStartExclusion(paths.root, options.monotonic)
      }
      // The check above reads the files. This one compares what was loaded, before any listener opens.
      const loaded = [standaloneOwnerToken, standaloneGateway!.gatewayToken, ...(whatsapp ? [whatsapp.credential] : [])]
      if (new Set(loaded).size !== loaded.length) throw new ConfigError(CREDENTIALS_EQUAL)
    }
    closers.push(() => whatsapp?.close())
    if (whatsapp && access)
      managed = createManagedGateway({
        storage,
        link: whatsapp,
        access,
        commands,
        turns: () => turns,
        modelReady: () => serviceReady && activationCommitted && Boolean(modelBoot?.configured),
        logger: logger.child({ module: 'access' }),
        now
      })
    const modelRuns = (): boolean => activationCommitted && Boolean(modelBoot?.configured)
    /** What opens the gateway's turn, delivery and photo routes: in standalone a connected Hermes route alone. */
    const gatewayReadyNow = (): boolean =>
      serviceReady && (!standalone || (modelRuns() && standaloneGateway?.status().state === 'connected'))
    /** The reported chatbot: a way to WhatsApp of either kind (docs/trd/system.md#standalone-service-readiness). */
    const chatbotReadyNow = (): boolean =>
      gatewayReadyNow() ||
      (serviceReady && modelRuns() && access?.available() === true && whatsapp?.binding()?.ready === true)
    const repliesBlocked = (): RepliesBlocked | null => {
      if (storage.writeFailing()) return 'storage_failing'
      try {
        if (packs().packs.size === 0) return 'no_characters'
      } catch {
        return 'no_characters'
      }
      return spendState(storage, config.llm.monthlyBudgetUsd, now).repliesAllowed ? null : 'budget_reached'
    }
    const standaloneReadiness = (): StandaloneReadiness => {
      const snapshot = standaloneModels?.snapshot()
      const hermes = standaloneGateway?.status()
      const active = chatbotReadyNow()
      return {
        configuration: snapshot?.configuration ?? 'setup_required',
        chatbot: active ? 'ready' : 'inactive',
        chatbotReason: active
          ? null
          : !activationCommitted
            ? 'pending_activation'
            : !serviceReady
              ? 'service_unavailable'
              : modelBoot?.configured
                ? 'hermes_disconnected'
                : snapshot?.configuration === 'invalid'
                  ? 'model_config_invalid'
                  : 'model_setup_required',
        appliedRevision: snapshot?.appliedRevision ?? null,
        ...(agentsOn && !agentsHeld() ? { agentsReason: 'agents_transport_missing' as const } : {}),
        ...(hermes ? { hermes } : {})
      }
    }
    const photoGateway = createPhotoGateway({
      storage,
      ...(legacyPhoto ? { ordinaryReceipt: { windowDays: config.records.windowDays, now } } : {}),
      delivery: photoDelivery,
      authenticated: (authorization) =>
        legacyPhoto?.authenticated(authorization) ?? standaloneGateway?.authorized(authorization) ?? false,
      authorized: (authorization, routeId, profile) =>
        legacyPhoto?.authorized(authorization, routeId, profile) ??
        standaloneGateway?.authorizedPhotoRoute(authorization, routeId, profile) ??
        false,
      passInactive: (request) => {
        if (storage.read((db) => isManagedAddress(db, request.chat))) return false
        const parent = standaloneGateway?.status()
        if (
          parent?.state !== 'connected' ||
          parent.protocolVersion !== 2 ||
          parent.profile !== request.profile ||
          parent.routeId === request.routeId ||
          currentPhotoRoute() === request.routeId
        )
          return false
        const chat = ensureChat(storage, { waId: request.chat, type: request.kind }, now)
        if (chat.type !== request.kind) return false
        const senderId = ensureSubject(storage, request.sender, now)
        const result = admitPhotoIngress(
          storage,
          {
            chatId: chat.chatId,
            senderId,
            mid: request.mid,
            routeId: request.routeId,
            evidenceHash: createHash('sha256').update(JSON.stringify(request)).digest('hex')
          },
          { kind: 'pass' },
          now
        )
        return result.kind === 'pass'
      },
      admit: (request) => {
        if (storage.read((db) => isManagedAddress(db, request.chat))) return Promise.resolve('conflict')
        const legacy = legacyPhoto?.status()
        const cutoff =
          legacy?.routeId === request.routeId ? legacy.notBeforeMs : standaloneGateway?.photoCutoff(request.routeId)
        if (cutoff === undefined) return Promise.resolve('conflict')
        // An old, missing, or implausibly future native timestamp never grants an image.
        // Ordinary facts may still pass through the existing admitted route.
        const eligible =
          request.eventAtMs !== undefined &&
          request.eventAtMs >= cutoff &&
          request.eventAtMs <= now().getTime() + 120_000
        return (
          turns.handlePhotoIngress?.(eligible ? request : { ...request, provenance: 'unknown' }) ??
          Promise.resolve('conflict')
        )
      },
      resumeOwned: (binding) => turns.resumeOwnedPhoto?.(binding)
    })
    const server = createGatewayServer({
      agentsGateway: agents?.gateway,
      agentsDrain: agents?.drain,
      ...(standalone ? {} : { legacyAuth: { mode: config.gateway.requireToken, token: legacyToken } }),
      turns,
      photoGateway,
      storage,
      logger,
      redactor,
      ready: () => serviceReady,
      chatbotReady: gatewayReadyNow,
      mediaReady: mediaReadyNow,
      installationMode,
      ...(standalone ? { standaloneReadiness } : {}),
      ...(standaloneGateway ? { standaloneGateway } : {}),
      ...(whatsapp ? { whatsapp } : {}),
      ...(whatsappUnloadedStart ? { whatsappUnloadedStart } : {}),
      ...(managed ? { managed } : {}),
      now,
      autofetch,
      ...(standalone
        ? {}
        : {
            groupContext: (input: GroupContextInput) =>
              keepGroupMessage(
                storage,
                input,
                {
                  selfIds: config.gateway?.selfIds,
                  packName: (id) => packs().packs.get(id)?.card.displayName
                },
                now
              )
          }),
      afterTurn: refreshUnavailableLine,
      health: () => ({
        ...(standby ? { standby: true } : {}),
        webPhotoRoute: currentPhotoRoute()
          ? {
              active: true,
              generation: standalone ? 'standalone' : 'legacy',
              mimes: photoRouteStatus()?.mimes ?? []
            }
          : undefined,
        snapshot: storage.read((db): Record<string, unknown> | undefined => {
          // The newest local snapshot: an off-site copy or a check starts right after one and must not hide it.
          const newest = db.prepare(
            "SELECT id, state, reason FROM backup_run WHERE reason NOT IN ('offsite', 'check') ORDER BY id DESC LIMIT 1"
          )
          return newest.get() as Record<string, unknown> | undefined
        })
      })
    })

    const modelStatus = createModelStatus({
      config,
      env: () => env,
      storage,
      ...(standalone
        ? { liveOnRefreshOnly: true, revision: modelBoot?.revision ?? null }
        : { appliedAt: configStatusHolder.appliedAt })
    })
    const siteServer = createSiteApiServer({
      agents: standalone && !agentsOn ? undefined : agents?.admin,
      ...(standalone ? { agentsReady: agentsHeld, agentsRoute: () => standaloneGateway?.agentsStatus()?.routeId } : {}),
      packValidation: { ceiling: config.prompt.maxSystemTokens, harnessRules },
      packPreview: (pack, message, live) =>
        previewPack({
          pack,
          config,
          harnessRules,
          message,
          live,
          toolNames: () => registry.toolNames(),
          runner:
            !standalone || (serviceReady && activationCommitted && Boolean(modelBoot?.configured)) ? runner : undefined
        }),
      extractorAvailable,
      socialMirrors,
      allowedOrigins: config.site.allowedOrigins,
      marketsPath: config.owner.marketsConfig,
      dashboardEntry: standalone ? true : env.AIRA_DASHBOARD_ENTRY === 'dashboard',
      installationMode,
      ...(standaloneModels
        ? {
            standaloneModels,
            standaloneReadiness,
            outboundPhotosReady: () => gatewayReadyNow() && !!standaloneGateway?.photoStatus(),
            repliesBlocked
          }
        : {}),
      ...(options.onActivationRequested ? { onActivationRequested: options.onActivationRequested } : {}),
      ...(standaloneSetup ? { standaloneSetup } : {}),
      ...(standaloneOwnerToken !== undefined ? { standaloneOwnerToken } : {}),
      ...(whatsapp ? { whatsapp } : {}),
      ...(access
        ? {
            access,
            // A managed chat that was set to pending has lost its grant, so its turn ends at once.
            onPending: (chatId: string) => {
              const managedChat = 'SELECT 1 FROM access_chat WHERE chat_id = ?'
              if (storage.read((db) => db.prepare(managedChat).get(chatId))) turns.cancel(chatId)
            }
          }
        : {}),
      ...(env.AIRA_OWNER_API_SOCKET ? { ownerApiSocket: env.AIRA_OWNER_API_SOCKET } : {}),
      ...(env.AIRA_OWNER_API_ORIGIN ? { ownerApiOrigin: env.AIRA_OWNER_API_ORIGIN } : {}),
      ...(options.channelDirectoryPath !== undefined ? { channelDirectoryPath: options.channelDirectoryPath } : {}),
      registry,
      packs,
      ...(options.siteDir ? { siteDir: options.siteDir } : {}),
      storage,
      paths,
      version: options.version ?? '0.0.0',
      ready: () => serviceReady,
      activeTurns: () => turns.active(),
      configStatus,
      deploymentSettings: (roles) => deploymentSettings(config, env, configStatus(), roles),
      modelStatus: (refresh) => modelStatus.get(refresh),
      roles: () => ({
        main: { configured: Boolean(mainRole) || subscription, breakerOpen: breaker.isOpen('main') },
        fallback: {
          configured: Boolean(fallbackRole) || wrapperFallback,
          breakerOpen: subscription ? (fallbackBreaker?.isOpen('main') ?? false) : breaker.isOpen('fallback')
        },
        judge: { configured: Boolean(moodJudge || memoryJudge), breakerOpen: false },
        media: { configured: mediaReadyNow(), breakerOpen: false }
      }),
      logger,
      now,
      onWrite: () => {
        pruneGroupContext(storage, standalone)
        syncChatFlags()
      }
    })

    let closing: Promise<void> | undefined
    async function shutdown() {
      serviceReady = false
      const deadline = performance.now() + config.shutdown.graceMs
      await Promise.all([turns.drain(config.shutdown.graceMs), agents?.close(deadline)])
      server.closeAllConnections()
      if (server.listening) await new Promise((resolve) => server.close(resolve))
      siteServer.closeAllConnections()
      if (siteServer.listening) await new Promise((resolve) => siteServer.close(resolve))
      for (const stop of closers) await stop()
      storage.close()
    }
    return {
      storage,
      paths,
      turns,
      registry,
      installationMode,
      chatbotReady: chatbotReadyNow,
      completeStartup,
      failStartup,
      ...(memory ? { memory } : {}),
      research: worker,
      feedback,
      server,
      siteServer,
      alerter,
      packs,
      configStatus,
      refreshUnavailableLine,
      snapshot: async (reason) => {
        try {
          const result = await takeSnapshot(storage, paths.snapshots, reason, now, { redactor })
          if (result.state === 'failed')
            storageFault('backup_failed', new Error(result.detail ?? 'snapshot failed'), true)
          return result
        } catch (error) {
          storageFault('backup_failed', error, true)
          throw error
        }
      },
      listen: async (port, host) => {
        // Standalone inherits no environment, but the container flag comes from its own Compose template.
        // A candidate must not answer the agents proxy, which reaches the service by name on the Compose network.
        if (!standby) await agents?.listen(options.env['AIRA_AGENTS_CONTAINER'] === '1' && host === '0.0.0.0')
        return new Promise<AddressInfo>((resolve, reject) => {
          server.once('error', reject)
          server.listen(port, host, () => resolve(server.address() as AddressInfo))
        })
      },
      listenSite: (port, host) =>
        new Promise((resolve, reject) => {
          siteServer.once('error', reject)
          siteServer.listen(port, host, () => resolve(siteServer.address() as AddressInfo))
        }),
      close() {
        closing ??= shutdown()
        return closing
      }
    }
  } catch (error) {
    alerter.raise('deploy_health', {})
    for (const stop of closers) await stop()
    storage.close()
    if (standaloneModels && modelBoot?.claimed && modelBoot.revision) {
      standaloneModels.failActivation(modelBoot.revision)
      throw new ConfigError('standalone model activation failed')
    }
    throw error
  }
}
