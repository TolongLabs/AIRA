// Live photo evaluation (docs/trd/harness.md#web-photo-acceptance). A release check, not a CI step: it calls real
// models. Keys come from the environment and are never printed.
//
//   bun scripts/photo-eval.ts --role fallback --split all --out eval-results
//   bun scripts/photo-eval.ts --score eval-results/photo-fallback-<stamp>.json   (re-score a recording, no network)

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  caseCue,
  caseDecisionInput,
  caseText,
  loadPhotoEvalSet,
  type PhotoEvalCase,
  type PhotoEvalRaw,
  scorePhotoCase,
  summarizePhotoEval
} from '../src/bench/photo-eval.js'
import { loadPack } from '../src/character/loader.js'
import { loadConfig } from '../src/config/loader.js'
import { createAnthropicClient } from '../src/models/anthropic-client.js'
import { createOpenAiClient } from '../src/models/openai-client.js'
import type { ModelClient, ModelMessage, ToolSchema } from '../src/models/types.js'
import { buildSystemBlocks, loadHarnessRules } from '../src/prompt/builder.js'
import { isProductPhotoSubject } from '../src/tools/core/web.js'
import { createExaPagePort, createExaSearchPort } from '../src/tools/exa.js'
import { selectPhotoCandidateDetailed } from '../src/tools/photo-candidates.js'
import { createSerpApiPhotoSearch, discoverPhotoCandidates } from '../src/tools/photo-discovery.js'
import { createFetchPagePort } from '../src/tools/ports.js'
import { NOT_SENT_DELIMITER, photoOfferSentence, photoOutcomeBrief, splitNotSentLine } from '../src/turn/photo-brief.js'
import { PHOTO_DECISION_TOOL, parsePhotoDecision, photoDecisionPrompt } from '../src/turn/photo-decision.js'

const { values } = parseArgs({
  options: {
    role: { type: 'string', default: 'fallback' },
    split: { type: 'string', default: 'all' },
    out: { type: 'string', default: 'eval-results' },
    score: { type: 'string' },
    'base-url': { type: 'string' },
    model: { type: 'string' },
    limit: { type: 'string' },
    concurrency: { type: 'string', default: '4' },
    discover: { type: 'boolean', default: false },
    rediscover: { type: 'string' }
  }
})

const cases = loadPhotoEvalSet()

function report(label: string, chosen: PhotoEvalCase[], raws: PhotoEvalRaw[]) {
  const lines = [`# ${label}`]
  for (const split of ['all', 'heldout', 'tune'] as const) {
    const s = summarizePhotoEval(chosen, raws, split)
    lines.push(
      `${split}: subject ${(s.subjectAccuracy * 100).toFixed(1)}% of ${s.photoCases}; count ${
        s.countAccuracy === null ? '-' : `${(s.countAccuracy * 100).toFixed(1)}%`
      }; must-not-send sends ${s.nosendSends}/${s.nosendCases}; cue recall ${(s.cueRecall * 100).toFixed(1)}%; ` +
        `persona sends ${s.personaSends}; invalid ${s.invalidDecisions}; denials ${s.denials}; decision median ${s.decisionMedianMs ?? '-'} ms; ` +
        `false-cue median ${s.falseCueDecisionMedianMs ?? '-'} ms` +
        (s.prepared ? `; prepared ${s.prepared.ok}/${s.prepared.of}` : '')
    )
  }
  const misses = chosen
    .map((c) => {
      const raw = raws.find((r) => r.id === c.id)
      return raw ? scorePhotoCase(c, raw) : undefined
    })
    .filter((r) => r && !r.correct)
    .map((r) => `${r!.id}${r!.heldout ? ' (held-out)' : ''}: sent=${r!.sent} source=${r!.source} subject=${r!.subject}`)
  return [...lines, 'misses:', ...misses].join('\n')
}

if (values.score) {
  const recorded = JSON.parse(readFileSync(values.score, 'utf8')) as { label: string; raws: PhotoEvalRaw[] }
  process.stdout.write(`${report(recorded.label, cases, recorded.raws)}\n`)
  process.exit(0)
}

const liveDiscovery = values.discover || values.rediscover !== undefined
const exaKey = liveDiscovery ? process.env['AIRA_EVAL_EXA_KEY']?.trim() : undefined
const serpKey = liveDiscovery ? process.env['AIRA_EVAL_SERPAPI_KEY']?.trim() : undefined
if (liveDiscovery) {
  const appKeys = [process.env['EXA_API_KEY']?.trim(), process.env['SERPAPI_API_KEY']?.trim()]
  if ((!exaKey && !serpKey) || (exaKey && appKeys.includes(exaKey)) || (serpKey && appKeys.includes(serpKey))) {
    process.stderr.write('BLOCKED: Set AIRA_EVAL_SERPAPI_KEY or AIRA_EVAL_EXA_KEY and use only separate test keys.\n')
    process.exit(2)
  }
}

const config = loadConfig('config.yml')
const role = values.role === 'main' ? 'main' : 'fallback'
const target = config.llm[role]
const model = values.model ?? target.model
const baseUrl = values['base-url'] ?? target.baseUrl
const apiKey = (role === 'main' ? process.env['LLM_API_KEY'] : process.env['LLM_FALLBACK_API_KEY']) ?? ''
// --rediscover makes no model call, so it needs no model key.
if (!apiKey && !values.rediscover) {
  process.stderr.write(`photo-eval needs ${role === 'main' ? 'LLM_API_KEY' : 'LLM_FALLBACK_API_KEY'}\n`)
  process.exit(2)
}
const prices = { usdPerMTokIn: target.usdPerMTokIn, usdPerMTokOut: target.usdPerMTokOut, usdPerMTokCached: 0 }
const client: ModelClient =
  target.provider === 'anthropic'
    ? createAnthropicClient({ baseUrl, apiKey, effort: target.effort, prices })
    : createOpenAiClient({ baseUrl, apiKey, effort: target.effort, prices })

const pack = loadPack('characters/example', 'repository')
const harnessRules = loadHarnessRules()
const SEND_PHOTO: ToolSchema = {
  name: 'send_photo',
  description: 'Attach one real photo from the web of the subject the member asked to see.',
  parameters: {
    type: 'object',
    properties: {
      subject: { type: 'string', description: 'What the photo should show, as a short search phrase.' },
      count: { type: 'integer', minimum: 1, maximum: 3 }
    },
    required: ['subject'],
    additionalProperties: false
  }
}

const plainPage = createFetchPagePort({ maxChars: config.search.pageMaxChars })
const page = exaKey
  ? createExaPagePort({ apiKey: exaKey, fallback: plainPage, maxChars: config.search.pageMaxChars })
  : plainPage
const search = exaKey ? createExaSearchPort({ apiKey: exaKey }) : undefined
const photoSearch = serpKey ? createSerpApiPhotoSearch({ apiKey: serpKey }) : undefined

/** Real discovery and candidate validation for one subject, with the core's preparation budget. */
async function discover(subject: string): Promise<{ ok: boolean; reason?: string; ms: number }> {
  const started = performance.now()
  const deadline = started + 16_000
  const signal = AbortSignal.timeout(16_000)
  const product = isProductPhotoSubject(subject)
  const args = { query: subject, subject, depiction: 'photo' as const, product }
  const found = await discoverPhotoCandidates({ ...args, photoSearch, search, signal, budgetMs: 8_000 })
  if ('reason' in found) return { ok: false, reason: found.reason, ms: Math.round(performance.now() - started) }
  const selection = await selectPhotoCandidateDetailed({
    ...args,
    candidates: found.candidates,
    comparisonSubject: found.comparisonSubject,
    page,
    allowedMimes: ['image/jpeg', 'image/png', 'image/webp'],
    signal,
    deadline,
    now: () => performance.now()
  })
  return 'reason' in selection
    ? { ok: false, reason: selection.reason, ms: Math.round(performance.now() - started) }
    : { ok: true, ms: Math.round(performance.now() - started) }
}

if (values.rediscover) {
  // Re-run real discovery, one case at a time, on a recording's sent subjects. No model call is made.
  const recorded = JSON.parse(readFileSync(values.rediscover, 'utf8')) as { label: string; raws: PhotoEvalRaw[] }
  for (const raw of recorded.raws) {
    const c = cases.find((x) => x.id === raw.id)
    if (!c || c.kind !== 'photo') continue
    const scored = scorePhotoCase(c, raw)
    if (scored.correct && scored.subject) raw.prepared = await discover(scored.subject)
  }
  const label = `${recorded.label}, rediscovered sequentially ${new Date().toISOString()}`
  const file = values.rediscover.replace(/\.json$/u, '-rediscovered.json')
  writeFileSync(file, `${JSON.stringify({ label, raws: recorded.raws }, null, 2)}\n`)
  process.stdout.write(`${report(label, cases, recorded.raws)}\n${file}\n`)
  process.exit(0)
}

function personaMessages(c: PhotoEvalCase): ModelMessage[] {
  const history: ModelMessage[] = (c.context ?? []).map((t) =>
    t.role === 'user' ? { role: 'user', content: t.text } : { role: 'assistant', content: t.text }
  )
  const quoted = c.quote ? `(Replying to: "${c.quote.text}")\n` : ''
  return [...history, { role: 'user', content: `${quoted}${caseText(c)}` }]
}

async function runCase(c: PhotoEvalCase): Promise<PhotoEvalRaw> {
  const owned = caseCue(c) !== undefined
  const raw: PhotoEvalRaw = {
    id: c.id,
    owned,
    decision: null,
    decisionMs: null,
    persona: null,
    personaRan: false,
    personaMs: null
  }
  if (!owned) return raw
  const started = performance.now()
  try {
    const response = await client.call({
      role,
      model,
      ...photoDecisionPrompt(caseDecisionInput(c)),
      tools: [PHOTO_DECISION_TOOL],
      toolChoice: { name: PHOTO_DECISION_TOOL.name },
      params: { max_tokens: 300 }
    })
    const call = response.toolCalls.find((t) => t.name === PHOTO_DECISION_TOOL.name)
    raw.decision = call ? JSON.stringify(call.args) : null
    if (!call) raw.decisionError = 'no forced call'
  } catch (error) {
    raw.decisionError = error instanceof Error ? error.message.slice(0, 200) : 'error'
  }
  raw.decisionMs = Math.round(performance.now() - started)
  let decision: ReturnType<typeof parsePhotoDecision>
  if (raw.decision !== null) decision = parsePhotoDecision(raw.decision)
  // The persona step runs on every owned turn; send_photo is offered only when the forced step failed.
  raw.personaRan = true
  const personaStarted = performance.now()
  try {
    const response = await client.call({
      role,
      model,
      system: buildSystemBlocks({
        pack,
        harnessRules,
        context: decision?.wantsPhoto
          ? photoOutcomeBrief('prepared', decision.subject)
          : decision === undefined
            ? `${photoOutcomeBrief('no_request')} ${photoOfferSentence}`
            : photoOutcomeBrief('no_request'),
        tone: 'friendly and relaxed',
        shape: 'Reply in one or two short sentences.'
      }),
      messages: personaMessages(c),
      tools: decision === undefined ? [SEND_PHOTO] : [],
      params: { max_tokens: 400 }
    })
    const split = splitNotSentLine(response.text)
    raw.personaText = split.reply.slice(0, 300)
    raw.notSent = split.notSent ?? null
    raw.delimiterLeak = split.reply.includes(NOT_SENT_DELIMITER)
    const call = response.toolCalls.find((t) => t.name === 'send_photo')
    if (call && typeof call.args['subject'] === 'string')
      raw.persona = {
        subject: call.args['subject'],
        ...(typeof call.args['count'] === 'number' ? { count: call.args['count'] } : {})
      }
  } catch {}
  raw.personaMs = Math.round(performance.now() - personaStarted)
  if (values.discover && c.kind === 'photo') {
    const scored = scorePhotoCase(c, raw)
    if (scored.correct && scored.subject) raw.prepared = await discover(scored.subject)
  }
  return raw
}

const chosen = cases
  .filter((c) => values.split === 'all' || (values.split === 'heldout') === c.heldout)
  .slice(0, values.limit ? Number(values.limit) : undefined)
const raws: PhotoEvalRaw[] = []
const queue = [...chosen]
await Promise.all(
  Array.from({ length: Math.max(1, Number(values.concurrency)) }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) raws.push(await runCase(c))
  })
)
const label = `${role} ${model} (${new Date().toISOString()})`
mkdirSync(values.out ?? 'eval-results', { recursive: true })
const file = join(values.out ?? 'eval-results', `photo-${role}-${Date.now()}.json`)
writeFileSync(file, `${JSON.stringify({ label, raws }, null, 2)}\n`)
process.stdout.write(`${report(label, chosen, raws)}\n${file}\n`)
