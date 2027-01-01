import type { Pack } from '../character/loader.js'
import type { LineKind } from '../character/schema.js'
import type { Attachment } from '../gateway/request.js'
import type {
  ModelFailureKind,
  ModelImage,
  ModelMessage,
  ModelUsage,
  PromptBlock,
  ToolSchema
} from '../models/types.js'
import type { EffortRoute } from '../prompt/situation.js'
import type { TurnRecordFields } from '../records/turn-record.js'
import type { Chat } from '../settings/chats.js'
import type { Resolved } from '../settings/settings.js'
import type { ModelPostResult } from '../social/result.js'
import type { Db } from '../storage/database.js'
import type { DeliveryKind } from './deliver.js'
import type { PhotoTurnControl } from './photo-phase.js'
import type { TurnSources } from './sources.js'

// The turn context and the seams of the turn pipeline (docs/trd/system.md#one-turn).
// The pipeline owns the order of the steps. Each seam is one step that another module implements.

/** Built by code at step 2. A model never supplies or changes any of it. */
export interface TurnContext {
  /** Session names exposed to this turn by a scoped lookup. */
  protectedNames?: string[]
  /** Recheck the newest speaker against private agent bindings before each action. */
  agentPerson?: () => string | null
  turnId: string
  chat: Chat
  /** The sender's subject id. */
  senderId: string
  character: Pack
  settings: Record<string, Resolved>
  kind: 'reply' | 'command' | 'scheduled'
  /** The delivery this turn is, for the mute and quiet rule. */
  delivery: DeliveryKind
  /** Core-validated route shared by every admitted waiter in this turn; absent for legacy or mixed routes. */
  typedRouteId?: string
  /** False once the grant of this managed chat has ended. Asked before each tool call. */
  mayAct?: () => boolean
  /** A core-owned standalone reminder may return text only; never offer or execute tools. */
  portableReminder?: true
  /** Native delivery requires an isolated, member-authorized preparation grant. */
  nativePhotoMode?: boolean
  photo?: PhotoTurnControl
  /** When all model work of this turn must end, in milliseconds since the epoch. */
  deadline: number
  /** The turn's URLs, registered at steps 2 and 5. Read tools open only these (docs/trd/tools.md#turn-sources). */
  sources: TurnSources
  /** For a skill-style command: the tool the command names. Its call is recorded with source `command`. */
  commandTool?: string
  /** Read sources of a completed research job, supplied by code for its footer. */
  researchSources?: string[]
  /** Footer kinds read at intake before the model ran: files first, then the link. */
  intakeKinds?: string[]
  /** Canonical URLs of links read at intake, so web tools do not open them again. */
  intakeUrls?: string[]
  /** Bounded post and visual evidence from this turn, keyed by the watched URL and its aliases. */
  watchedEvidence?: Map<string, { text: string; result?: ModelPostResult }>
  /** Social addresses intake opened this turn. A failed one closes read_post and read_page to it. */
  intakeTriedSocialUrls?: { url: string; failed: boolean }[]
  /** Text of the message(s) this turn answers, supplied by code. */
  messageText?: string
  /** The effort route set once for this turn (docs/trd/models.md#effort-routes). Absent: `normal`. */
  effortRoute?: EffortRoute
  /** Pictures identify_image may look up, in index order (docs/trd/tools.md#reverse-image-hints). */
  images?: TurnImage[]
}

/** A picture of this turn: a file the gateway saved, or a photo URL of a post read at intake. */
export type TurnImage = { kind: 'file'; attachment: Attachment } | { kind: 'url'; url: string }

export interface WindowMessage {
  role: 'user' | 'assistant'
  /** The subject who wrote a user message. */
  senderId?: string
  /** The turn that answers a user message, or the turn that wrote a reply. */
  turnId?: string
  content: string
  /** A reply code wrote with no model call, such as a direct command's answer. */
  byCode?: boolean
  /** An owned photo reply whose delivery wording is not persona history. */
  photoReply?: boolean
  /** The subject of a photo confirmed delivered with this reply. */
  photoSubject?: string
  /** The message a user message quotes. It is untrusted and never part of the sender's own text. */
  quote?: { text: string; ofAira: boolean }
  at: string
}

export interface TurnInput {
  context: TurnContext
  /** The conversation window, oldest first, up to and including the messages this turn answers. */
  window: WindowMessage[]
  /** The user messages this turn answers. */
  pending: WindowMessage[]
  /** These images count for effort selection. A successful provider read is recorded separately. */
  pendingImages?: boolean
  /** What the files those messages carried show, as labelled text for prompt block 4. Absent: no files. */
  media?: string
  /** Unaddressed group messages before this turn, oldest first, for prompt background only. */
  groupChat?: { senderId: string; content: string; at: string }[]
  /** Why a shared post's media was not sent, one plain cause each. Present only on a media notice turn. */
  mediaNotice?: string[]
  acceptsVideo?: boolean
  /** The line of each read post a media notice explains, as untrusted text (ADR-0219). */
  mediaNoticePosts?: string[]
  /** True when this turn carries its own shape (media notice, research job, hand-over): no situational coverage. */
  ownShape?: boolean
}

/** Step 5. Prompt Engine implements it. */
export interface BuiltPrompt {
  system: PromptBlock[]
  messages: ModelMessage[]
  /** What the build decided, for the turn record: mood, its source, the shape seed, the length bypass. */
  record: TurnRecordFields
  /** Anything the cleaner needs from the build, such as the reply shape. Opaque to the pipeline. */
  shape?: unknown
}
export interface PromptBuilder {
  build(input: TurnInput): Promise<BuiltPrompt> | BuiltPrompt
}

export interface OfferedTool {
  /** This photo offer records a persona nomination for preparation after the model run. */
  deferredPhoto?: true
  schema: ToolSchema
  /** False while withdrawn from later model steps. A call the model still makes is refused by the registry. */
  available?(): boolean
  /** Runs one call. It never throws: a failure is a typed result. */
  call(
    args: unknown,
    callId: string,
    signal: AbortSignal
  ): Promise<{ ok: boolean; content: string; receiptId?: string }>
  /** Code-only preparation of a validated pinned photo. Never exposed in the model tool schema. */
  policyCall?(
    args: unknown,
    callId: string,
    signal: AbortSignal
  ): Promise<{ ok: boolean; content: string; receiptId?: string }>
}

/** One model request the runner made, for the model_call table. */
export interface ModelCallRecord {
  role: string
  model: string
  transport: string
  /** Effort sent for this call, when set. */
  effort?: string
  attempt: number
  startedAt: Date
  durationMs: number
  usage?: ModelUsage
  costUsd?: number
  error?: unknown
  failureKind?: ModelFailureKind
}

export interface RunResult {
  /** The preparation phase returns no member-facing prose. */
  text: string
  usage: ModelUsage
  costUsd: number
  model: string
  role: string
  transport: string
  /** Cumulative when a shared tool budget is supplied. */
  toolMs?: number
  calls: ModelCallRecord[]
  /** Which chain limit ended the tool chain, if one did. */
  chainLimit?: 'calls' | 'time'
  /** Cumulative when a shared tool budget is supplied. */
  receipts: string[]
}

/** The route that gave a first reply. A regeneration answers on that route or fails; it never moves to another. */
export interface ReplyTarget {
  transport: string
  role: string
  /** The model id as the routed client records it: the configured id, not the provider's report. */
  model: string
}

export type PhotoRunPhase = 'photo-resolve' | 'photo-prepare' | 'photo-facts'

/** Turn-owned accounting, shared by the photo phases. Mutated by budget operations. */
export interface TurnToolBudget {
  toolCalls: number
  toolMs: number
  preparationToolMs: number
  factualToolMs: number
  modelAttempts: number
  resolverAttempts: number
  maxModelAttempts?: number
  factualModelReserve?: number
  receipts: string[]
  chainLimit?: 'calls' | 'time'
  maxToolCalls?: number
  timeBudgetMs?: number
  /** Independent preparation tool allowance; defaults to the runner tool time limit. */
  preparationTimeBudgetMs?: number
  /** Outstanding obligations, initialized from the full list before preparation. */
  firstTools?: string[]
  /** The registry's model-facing outcome of the one attempted photo call, if any. */
  preparation?: { callId: string; ok: boolean; content: string; receiptId?: string }
  /** A factual handoff requires no active or unconfirmed photo session. */
  photoPhase: 'pending' | 'resolving' | 'resolved' | 'preparing' | 'closed' | 'unconfirmed' | 'skipped'
  running: boolean
}

export interface ReplyVision {
  images: readonly ModelImage[]
  onRead?: () => void
  readonly attemptedWatcher?: boolean
  readonly hasWatcher?: boolean
  allowed: () => boolean
  evidence: (signal?: AbortSignal) => Promise<string>
  messageIndex: number
}

/** Step 6. Models implements it: one loop, one tool set, one voice. It rejects with a ModelError. */
export interface TurnRunner {
  run(input: {
    system: PromptBlock[]
    messages: ModelMessage[]
    tools: OfferedTool[]
    context: TurnContext
    signal: AbortSignal
    /**
     * For commands: until each named tool has been called once, only the named tools not yet called are offered.
     * The model fills their arguments, or asks one question and calls nothing.
     */
    onCall?: (record: ModelCallRecord) => void
    onSpendError?: (error: unknown) => void
    firstTools?: string[]
    /** Maximum tool calls this turn may make (never above the deployment ceiling in the runner). */
    maxToolCalls?: number
    /** Regeneration: the prior reply route. Factual phases route independently. */
    replyTarget?: ReplyTarget
    vision?: ReplyVision
    /** Shared by resolution, preparation and facts; model usage and calls remain per run. */
    sharedBudget?: TurnToolBudget
    phase?: PhotoRunPhase
    /** Photo resolution schema whose arguments supply the decision. */
    forcedTool?: ToolSchema
    /** Pure schema check of the actual resolver response (never a grounding check). */
    validateResolutionText?: (text: string) => boolean
  }): Promise<RunResult>
}

/** Step 7. Format implements it. */
export interface CleanedReply {
  /** The content returned to the gateway: bubbles separated by break lines, then attachment lines. */
  content: string
  bubbleCount: number
  /** The cleaning steps that changed the text. */
  steps: string[]
  /** Set when the chain replaced the reply with a pack line. */
  replacedBy?: LineKind
  /** Set when the reply stepped out of its role: the name of the pattern it matched, never its text. */
  fourthWall?: string
  stickerId?: string
  attachments?: string[]
  /** The chosen source URLs and their original footer line, for optional short links. */
  footerSources?: { urls: string[]; line: string }
  /** How the reply fared against an explicit format request (docs/trd/prompt-engine.md#format-requests). */
  formatOutcome?: TurnRecordFields['formatOutcome']
  /** `lookup` when a lookup tool succeeded this turn (docs/trd/prompt-engine.md#situations). */
  situation?: TurnRecordFields['situation']
}
export interface ReplyCleaner {
  clean(input: {
    text: string
    context: TurnContext
    built: BuiltPrompt
    run: RunResult
    photoOutcome?: import('../format/photo-reply.js').PhotoReplyOutcome | 'pending'
  }): CleanedReply
}

/** Tools offered to this turn, already filtered by the chat's features and permissions. Tools implements it. */
export interface ToolOffer {
  offered(context: TurnContext): OfferedTool[]
}

/** A command this chat may use (docs/trd/tools.md#explicit-calls-text-commands). */
export interface CommandMatch {
  /** Keys a direct call in place of its turn's id: the message's, so that its repeat replays a committed result. */
  callKey?: string
  /** Position among direct calls. Distinguishes their idempotency keys within a turn. */
  index?: number
  /** A plain confirmation of an open offer uses the pack line. */
  acceptsOffer?: boolean
  /** The command name as typed, lower case, without the slash. */
  name: string
  /** The tool the command names, after routing. */
  tool: string
  kind: 'direct' | 'skill'
  /** For a direct command: the tool's arguments, built by code. */
  args?: unknown
  /** The text following this command, up to the next matched command or end of message. */
  rest: string
}

/** Step 4. Commands implements it. */
export interface CommandRouter {
  /** Pure. Empty for text with no command this chat may use. Returns matches in order, up to commands.maxPerMessage. */
  match(text: string, context: TurnContext): CommandMatch[]
  /** Runs a direct command: code runs the handler and writes the answer. No model call. */
  runDirect(match: CommandMatch, context: TurnContext): Promise<{ ok: boolean; text: string; receipts: string[] }>
  /** Data a skill-style command needs before the model fills the arguments, as one labelled, untrusted block. */
  contextFor(match: CommandMatch, context: TurnContext): Promise<string | undefined>
}

/** Hooks that commit with the close of a turn or decide before it runs. */
export interface TurnHooks {
  /** False when the monthly cap stops replies. Models implements it. */
  spendAllows?: () => boolean
  /** Runs in the closing transaction of a delivered turn: queue memory work here. */
  onDelivered?: (db: Db, context: TurnContext) => void
}
