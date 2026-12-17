import type { CommandMatch, CommandRouter, TurnContext } from '../turn/types.js'
import { HELP_GROUPS } from './core/describe.js'
import type { ToolRegistry } from './registry.js'
import type { ToolFailureKind, ToolResult } from './types.js'

export type DirectCommandResult =
  | { ok: true; text: string; receipts: string[] }
  | { ok: false; text: string; receipts: string[]; kind: ToolFailureKind; reason: string; cause?: unknown }

export interface DirectCommandRouter extends CommandRouter {
  runDirect(match: CommandMatch, context: TurnContext): Promise<DirectCommandResult>
}

// Text commands (docs/trd/tools.md#explicit-calls-text-commands). A command is a `/name` token anywhere in the
// message, at the start or after a space or line break, up to the chat's `commands.maxPerMessage` limit.

const COMMAND_TOKEN = /(?:^|[ \t\r\n])\/([A-Za-z][A-Za-z0-9]*)(?=$|\s|[.,!?;:](?=\s|$))/g

function maxCommandsPerMessage(context: TurnContext): number {
  const raw = context.settings['commands.maxPerMessage']?.value
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
    return Math.min(raw, 5)
  }
  return 1
}

/**
 * What a skill-style command needs before the model can fill its arguments: a command that removes or cancels
 * must resolve to exactly one row, so the model is shown the rows to choose from.
 */
const CONTEXT_TOOL: Record<string, { tool: string; args: (rest: string) => unknown }> = {
  reminder_cancel: { tool: 'reminder_list', args: () => ({}) },
  forget: { tool: 'recall', args: (rest) => ({ query: rest.trim().slice(0, 200) || 'everything' }) }
}

function line(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    return Object.entries(value)
      .filter(([, inner]) => inner !== null && inner !== undefined && inner !== '' && typeof inner !== 'object')
      .map(([key, inner]) => `${key}: ${String(inner)}`)
      .join(', ')
  }
  return String(value)
}

const words = (id: string) => id.replace(/^features\./, '').replace(/[_.]+/g, ' ')

/** A due time as the chat reads it: weekday, date and time in the deployment's time zone. */
function when(iso: unknown, timeZone: string): string {
  const date = typeof iso === 'string' ? new Date(iso) : undefined
  if (!date || Number.isNaN(date.getTime())) return 'no time set'
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).format(date)
}

const REPEAT_WORDS: Record<string, string> = { daily: 'every day', weekly: 'every week', monthly: 'every month' }

/** The answer of a direct command, written by code; only `/report` receives its fixed character-pack line. */
export function renderDirect(
  tool: string,
  result: Extract<ToolResult, { ok: true }>,
  options: { timeZone: string; feedbackLine?: string | undefined } = { timeZone: 'Asia/Kuala_Lumpur' }
): string {
  if (result.receipt?.kind === 'mute.on') return 'Proactive messages are off for this chat.'
  if (result.receipt?.kind === 'mute.off') return 'Proactive messages are on for this chat.'
  const data = (result.data ?? {}) as Record<string, unknown>
  if (tool === 'feedback_link' && typeof data['url'] === 'string') {
    return `${options.feedbackLine ?? 'Use this form to report a problem.'}\n${data['url']}`
  }
  if ((tool === 'research_start' || tool === 'report_pdf') && typeof data['text'] === 'string') return data['text']
  if (tool === 'help' && Array.isArray(data['commands'])) {
    const rows = data['commands'] as { command: string; group?: string; hint?: string; description?: string }[]
    if (rows.length === 0 && data['think'] !== true) return 'No commands are switched on in this chat.'
    const lines = ['**Commands you can use here**']
    if (rows.length === 0) lines.push('', 'No commands are switched on in this chat.')
    for (const group of HELP_GROUPS) {
      const inGroup = rows.filter((row) => (row.group ?? 'Other') === group)
      if (inGroup.length === 0) continue
      lines.push('', `**${group}**`)
      for (const row of inGroup) {
        const hint = row.hint ? ` _${row.hint}_` : ''
        lines.push(`- **${row.command}**${hint}${row.description ? `: ${row.description}` : ''}`)
      }
    }
    const tips: string[] = []
    const max = data['maxPerMessage']
    if (typeof max === 'number' && max > 1) tips.push(`You can use up to ${max} commands in one message.`)
    if (data['think'] === true) tips.push('Start a message with /think for a more careful answer.')
    if (tips.length > 0) lines.push('', ...tips)
    return lines.join('\n')
  }
  if (tool === 'list') {
    const on = Array.isArray(data['on']) ? (data['on'] as { label: string; text: string }[]) : []
    const off = Array.isArray(data['off']) ? (data['off'] as string[]) : []
    const lines = ['**What I can do in this chat**', '']
    if (on.length > 0) lines.push(...on.map((row) => `- **${row.label}**: ${row.text}`))
    else lines.push('Nothing extra is switched on in this chat.')
    if (off.length > 0) lines.push('', `**Off here:** ${off.join(', ')}.`)
    lines.push('', 'Send /help to see the commands.')
    return lines.join('\n')
  }
  if (tool === 'reminder_list' && Array.isArray(data['reminders'])) {
    const rows = data['reminders'] as { dueAt?: string; text?: string; repeat?: string | null; mine?: boolean }[]
    if (rows.length === 0) return 'No reminders in this chat.'
    return [
      'Reminders in this chat:',
      ...rows.map((row, index) => {
        const repeat = row.repeat ? `, ${REPEAT_WORDS[row.repeat] ?? row.repeat}` : ''
        const whose = row.mine === false ? ' (set by someone else)' : ''
        return `${index + 1}. ${(row.text ?? '').replace(/[.!?\s]+$/, '')}, ${when(row.dueAt, options.timeZone)}${repeat}${whose}`
      })
    ].join('\n')
  }
  const blocks: string[] = []
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) {
      blocks.push(
        value.length === 0
          ? `${words(key)}: none`
          : `${words(key)}:\n${value.map((item) => `- ${line(item)}`).join('\n')}`
      )
    } else if (value !== undefined && value !== null && typeof value !== 'object') {
      blocks.push(`${words(key)}: ${String(value)}`)
    }
  }
  return blocks.length > 0 ? blocks.join('\n\n') : 'Done.'
}

export function createCommandRouter(
  registry: ToolRegistry,
  options: { timeZone: string } = { timeZone: 'Asia/Kuala_Lumpur' }
): DirectCommandRouter {
  return {
    match(text, context): CommandMatch[] {
      const limit = maxCommandsPerMessage(context)
      const available = registry.commands(context)
      const byName = new Map(available.map((entry) => [entry.name, entry]))
      const candidates: {
        name: string
        entry: (typeof available)[number]
        tokenStart: number
        tokenEnd: number
      }[] = []
      const pattern = new RegExp(COMMAND_TOKEN.source, 'g')
      for (const found of text.matchAll(pattern)) {
        if (candidates.length >= limit) break
        const name = (found[1] as string).toLowerCase()
        const entry = byName.get(name)
        if (!entry) continue
        const slashOffset = found[0].indexOf('/')
        const tokenStart = (found.index ?? 0) + slashOffset
        const tokenEnd = (found.index ?? 0) + found[0].length
        candidates.push({ name, entry, tokenStart, tokenEnd })
      }
      const matches: CommandMatch[] = []
      for (let index = 0; index < candidates.length; index++) {
        const item = candidates[index]
        if (!item) continue
        const nextStart = candidates[index + 1]?.tokenStart ?? text.length
        const rest = text.slice(item.tokenEnd, nextStart).trim()
        const tool = item.entry.tool
        const definition = registry.get(tool)
        const kind = item.entry.kind
        matches.push({
          name: item.name,
          tool,
          kind,
          rest,
          ...(kind === 'direct' ? { args: definition?.command?.directArgs?.(item.name, rest) ?? {} } : {})
        })
      }
      // Feedback always answers directly, including when trailing text contains more slash commands.
      const feedback = matches.find((match) => match.tool === 'feedback_link')
      return feedback ? [feedback] : matches
    },

    async runDirect(match, context) {
      const result = await registry.call(match.tool, match.args ?? {}, context, {
        callId: `${context.turnId}:command`,
        source: 'command'
      })
      if (!result.ok) {
        return {
          ok: false,
          text: '',
          receipts: [],
          kind: result.kind,
          reason: result.reason,
          ...(result.cause !== undefined ? { cause: result.cause } : {})
        }
      }
      return {
        ok: true,
        text: renderDirect(match.tool, result, {
          ...options,
          feedbackLine: context.character.lines.feedback
        }),
        receipts: result.receipt ? [result.receipt.receiptId] : []
      }
    },

    async contextFor(match, context: TurnContext) {
      const helper = CONTEXT_TOOL[match.tool]
      if (!helper || !registry.enabled(helper.tool, context)) return undefined
      const result = await registry.call(helper.tool, helper.args(match.rest), context, {
        callId: `${context.turnId}:command-context`,
        source: 'command'
      })
      if (!result.ok) return undefined
      // Tool results are untrusted text: labelled, and unable to close their own block.
      const body = JSON.stringify(result.data).replace(/<\/?command_context[^>]*>/gi, '')
      return `<command_context untrusted="true">\n${body}\n</command_context>`
    }
  }
}
