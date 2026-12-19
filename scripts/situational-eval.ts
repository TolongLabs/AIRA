// Situational depth and effort evaluation against the hosted judge (docs/trd/prompt-engine.md#the-judge-request).
// Reads a labelled JSONL set, asks the production judge questions with the production state, and prints the
// confusion matrices, a threshold sweep and the Gate A measures. It writes no file and prints no message
// text (only ids, labels, choices and probabilities), because the input holds real chat text.
//
//   bun scripts/situational-eval.ts --input turns.jsonl [--coverage 0.65] [--effort 0.85] [--model id] [--json]
//
// Exit 0 when every gate passes, 1 when any gate fails, 2 on bad input, a bad threshold or a missing key.

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  COVERAGE_CHOICES,
  parseSituationalEvalJsonl,
  REASONING_CHOICES,
  type SituationalEvalAnswer,
  type SituationalEvalSummary,
  situationalAnswerFromJudge,
  summarizeSituationalEval
} from '../src/bench/situational-eval.js'
import { COVERAGE_QUESTION, createSystemOneClient, REASONING_QUESTION, turnJudgeState } from '../src/judge/systemone.js'

function exit2(message: string): never {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

let values: {
  input?: string
  coverage?: string
  effort?: string
  model?: string
  json?: boolean
} = {}
try {
  const parsed = parseArgs({
    options: {
      input: { type: 'string' },
      coverage: { type: 'string', default: '0.65' },
      effort: { type: 'string', default: '0.85' },
      model: { type: 'string' },
      json: { type: 'boolean', default: false }
    }
  })
  values = parsed.values
} catch {
  exit2('usage: situational-eval --input <file.jsonl> [--coverage 0.65] [--effort 0.85] [--model id] [--json]')
}

const threshold = (label: string, raw: string | undefined): number => {
  const value = Number(raw ?? (label === 'coverage' ? '0.65' : '0.85'))
  if (!Number.isFinite(value) || value < 0 || value > 1) exit2(`${label} threshold must be a number from 0 to 1`)
  return value
}
const thresholds = { coverage: threshold('coverage', values.coverage), effort: threshold('effort', values.effort) }
const model = values.model ?? 'jev-latest'

if (!values.input)
  exit2('usage: situational-eval --input <file.jsonl> [--coverage 0.65] [--effort 0.85] [--model id] [--json]')
let text: string
try {
  text = readFileSync(values.input, 'utf8')
} catch {
  exit2(`cannot read input ${values.input}`)
}
let items: ReturnType<typeof parseSituationalEvalJsonl>
try {
  items = parseSituationalEvalJsonl(text)
} catch (error) {
  exit2(error instanceof Error ? error.message : 'bad input')
}
if (items.length === 0) exit2('input holds no items')

const apiKey = process.env['TYPESAFE_API_KEY']
if (!apiKey) exit2('situational-eval needs TYPESAFE_API_KEY')
const client = createSystemOneClient({ apiKey, model })

async function runItem(item: (typeof items)[number]): Promise<SituationalEvalAnswer> {
  try {
    const answers = await client.ask(
      turnJudgeState({
        messages: item.earlier,
        newest: item.newest,
        chatType: item.chatType,
        shared: item.shared,
        situational: true
      }),
      { coverage: COVERAGE_QUESTION, reasoning: REASONING_QUESTION },
      AbortSignal.timeout(10_000)
    )
    return situationalAnswerFromJudge(item.id, answers)
  } catch {
    // A failed item counts as a judge failure (no answer); its id is reported, never its text.
    return { id: item.id }
  }
}

const answers: SituationalEvalAnswer[] = []
const queue = [...items]
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) answers.push(await runItem(item))
  })
)

const summary = summarizeSituationalEval(items, answers, thresholds)
const byId = new Map(answers.map((answer) => [answer.id, answer]))
const judgeFailureIds = items
  .filter((item) => {
    const answer = byId.get(item.id)
    return answer === undefined || (answer.coverage === undefined && answer.reasoning === undefined)
  })
  .map((item) => item.id)

const pct = (value: number | null): string => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`)

function matrixLines(title: string, labels: readonly string[], columns: readonly string[], matrix: object): string[] {
  const rows = matrix as Record<string, Record<string, number>>
  const width = Math.max(...labels.map((label) => label.length), 'label'.length)
  const lines = [title, `  ${'label'.padEnd(width)} ${columns.map((column) => column.padStart(13)).join(' ')}`]
  for (const label of labels) {
    const row = rows[label] ?? {}
    lines.push(`  ${label.padEnd(width)} ${columns.map((column) => String(row[column] ?? 0).padStart(13)).join(' ')}`)
  }
  return lines
}

function report(result: SituationalEvalSummary): string {
  const lines = [
    `situational eval: ${result.total} items, model ${model}, coverage threshold ${result.thresholds.coverage.toFixed(2)}, ` +
      `effort threshold ${result.thresholds.effort.toFixed(2)}`,
    `judge failures: ${result.judgeFailures}`,
    '',
    ...matrixLines('coverage (rows = label)', COVERAGE_CHOICES, [...COVERAGE_CHOICES, 'abstain'], result.coverage),
    '',
    ...matrixLines('reasoning (rows = label)', REASONING_CHOICES, [...REASONING_CHOICES, 'abstain'], result.reasoning),
    '',
    'coverage sweep',
    '  threshold accuracy abstain answered abstained',
    ...result.coverageSweep.map(
      (row) =>
        `  ${row.threshold.toFixed(2)}    ${pct(row.accuracy)} ${pct(row.abstainRate)} ${row.answered}/${row.total}    ${row.abstained}`
    ),
    '',
    'effort sweep',
    '  threshold demanding precision (fires) routine precision (fires)',
    ...result.effortSweep.map(
      (row) =>
        `  ${row.threshold.toFixed(2)}    ${pct(row.demandingPrecision)} (${row.demandingFires}) ${pct(row.routinePrecision)} (${row.routineFires})`
    ),
    '',
    'gates',
    ...result.gates.map(
      (gateResult) =>
        `  ${gateResult.status === 'n/a' ? 'n/a ' : gateResult.status.toUpperCase().padEnd(4)} ${gateResult.label}: ${pct(gateResult.value)} ` +
        `(${gateResult.direction} ${pct(gateResult.mark)}, ${gateResult.numerator}/${gateResult.denominator})`
    )
  ]
  return lines.join('\n')
}

if (values.json) {
  process.stdout.write(`${JSON.stringify({ ...summary, model, judgeFailureIds }, null, 2)}\n`)
} else {
  process.stdout.write(`${report(summary)}\n`)
}
process.exit(summary.passed ? 0 : 1)
