import { z } from 'zod'
import { chainingOn } from '../../turn/group-context.js'
import type { TurnContext } from '../../turn/types.js'
import type { ToolRegistry } from '../registry.js'
import type { ToolDefinition } from '../types.js'

const emptySchema = z.strictObject({})

/** The `/help` headings, in the order members see them (docs/trd/tools.md#direct-command-answers). */
export const HELP_GROUPS = [
  'Memory',
  'Reminders',
  'Search and writing',
  'Lessons',
  'My Agents',
  'This chat',
  'Other'
] as const
export type HelpGroup = (typeof HELP_GROUPS)[number]

/**
 * What `/help` says for a command, in plain words for members. The tool description is written for the model.
 * `hint` names what to type after the command, for commands that take text.
 */
const HELP_TEXT: Readonly<Record<string, { group: HelpGroup; hint?: string; text: string }>> = {
  remember: { group: 'Memory', hint: 'something', text: 'Saves something about you.' },
  recall: { group: 'Memory', hint: 'topic', text: 'Finds what I remember about a topic.' },
  forget: { group: 'Memory', hint: 'something', text: 'Forgets one thing I remembered.' },
  remind: { group: 'Reminders', hint: 'what and when', text: 'Sets a reminder.' },
  reminders: { group: 'Reminders', text: 'Lists the reminders in this chat.' },
  cancel: { group: 'Reminders', hint: 'which one', text: 'Cancels one of your reminders.' },
  search: { group: 'Search and writing', hint: 'words', text: 'Searches the web.' },
  history: { group: 'Search and writing', hint: 'words', text: 'Searches what was said in this chat.' },
  research: { group: 'Search and writing', hint: 'topic', text: 'Researches a topic and sends the findings here.' },
  pdf: { group: 'Search and writing', text: 'Sends your latest research as a PDF while the offer is open.' },
  doc: { group: 'Search and writing', hint: 'topic', text: 'Writes a long answer as a document.' },
  lyrics: { group: 'Lessons', hint: 'song', text: 'Finds the lyrics of a song.' },
  song: { group: 'Lessons', hint: 'title', text: 'Shows a saved song with its readings.' },
  word: { group: 'Lessons', hint: 'word', text: 'Looks up a word and where it came up.' },
  dev: { group: 'My Agents', text: 'Lists your coding sessions.' },
  list: { group: 'This chat', text: 'Says what I can do here.' },
  help: { group: 'This chat', text: 'Shows this list.' },
  mute: { group: 'This chat', text: 'Stops your reminders and messages I would send on my own, until /unmute.' },
  unmute: { group: 'This chat', text: 'Turns them back on.' },
  report: { group: 'This chat', text: 'Opens a private form to report a problem.' }
}

/**
 * The features `/list` describes, in the order members see them. `tools` marks a feature that works only through its
 * tools, so it counts as on only while one of them is registered and usable here. The live context, tool footer and
 * messages-first switches are not listed; owner tools show only while on; group context only in groups.
 */
const FEATURES: readonly { key: string; label: string; text: string; tools?: true; hiddenWhenOff?: true }[] = [
  {
    key: 'features.memory',
    label: 'Memory',
    text: 'Ask me to remember something, or use /remember. /recall finds it.',
    tools: true
  },
  { key: 'features.reminders', label: 'Reminders', text: 'Ask me to remind you, or use /remind.', tools: true },
  { key: 'features.search', label: 'Web search', text: 'I look things up and read web pages.', tools: true },
  { key: 'features.social', label: 'Social posts', text: 'Send me a post link and I read it.', tools: true },
  { key: 'features.autofetch', label: 'Post media', text: 'Share a post link and I send its photos or video here.' },
  { key: 'features.photos', label: 'Web photos', text: 'Ask me for a photo and I find one.', tools: true },
  {
    key: 'features.media',
    label: 'Media watching',
    text: 'Send me pictures, voice notes or videos and I take a look.'
  },
  {
    key: 'features.identify',
    label: 'Image identification',
    text: 'Ask what a picture shows and I search for it.',
    tools: true
  },
  { key: 'features.research', label: 'Research', text: '/research gets you a longer report.', tools: true },
  { key: 'features.reports', label: 'Documents', text: '/doc writes a long answer as a document.', tools: true },
  { key: 'features.voice', label: 'Voice notes', text: 'I reply with voice notes.' },
  {
    key: 'features.contextChaining',
    label: 'Group context',
    text: "When you call me, I read the group's recent messages."
  },
  { key: 'features.lessons', label: 'Lessons', text: 'Use /song and /word to study songs and words.', tools: true },
  {
    key: 'features.feedback',
    label: 'Feedback',
    text: '/report opens a private form to report a problem.',
    tools: true
  },
  {
    key: 'features.agents',
    label: 'My Agents',
    text: '/dev lists your coding sessions.',
    tools: true,
    hiddenWhenOff: true
  },
  {
    key: 'features.owner',
    label: 'Owner tools',
    text: 'Ask me about markets.',
    tools: true,
    hiddenWhenOff: true
  }
]

/** The first sentence of a model-facing description, for a command with no plain text of its own. */
function firstSentence(text: string): string {
  return text.match(/^[^.!?]*[.!?]/)?.[0] ?? text
}

export function helpTool(
  registry: ToolRegistry,
  options: ListOptions = {}
): ToolDefinition<z.infer<typeof emptySchema>> {
  return {
    name: 'help',
    description: 'Lists the commands this chat may use.',
    schema: emptySchema,
    mode: 'explicit',
    mutates: false,
    command: {
      names: ['help'],
      kind: 'direct',
      usage: '/help',
      directArgs: () => ({})
    },
    handler(_args, context) {
      // Each group keeps the order of HELP_TEXT; a command without an entry goes last, by name.
      const order = Object.keys(HELP_TEXT)
      const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length)
      const entries = [...registry.commands(context)]
        .filter((entry) => commandServed(registry.get(entry.tool)?.feature, context, options))
        .sort((a, b) => rank(a.name) - rank(b.name))
      const commands = entries.map((entry) => {
        const plain = HELP_TEXT[entry.name]
        return {
          command: `/${entry.name}`,
          group: plain?.group ?? 'Other',
          ...(plain?.hint ? { hint: plain.hint } : {}),
          description: plain?.text ?? firstSentence(registry.get(entry.tool)?.description ?? '')
        }
      })
      if (registry.enabled('agents_lookup', context) && !commands.some((row) => row.command === '/dev')) {
        commands.push({ command: '/dev', group: 'My Agents', description: 'Lists your coding sessions.' })
      }
      if (context.chat.type === 'dm' && commands.some((row) => row.command === '/dev')) {
        commands.push({ command: '/dev help', group: 'My Agents', description: 'Shows how to use /dev.' })
      }
      const rawMax = context.settings['commands.maxPerMessage']?.value
      const maxPerMessage =
        typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax >= 1 ? Math.min(rawMax, 5) : 1
      return { ok: true, data: { commands, ...(maxPerMessage > 1 ? { maxPerMessage } : {}) } }
    }
  }
}

/**
 * What this install can serve, so `/list` never names a feature that cannot work here
 * (docs/trd/tools.md#direct-command-answers).
 */
export interface ListOptions {
  /** Features this install can never serve. `/list` leaves them out, on or off. */
  unsupported?: ReadonlySet<string>
  /** Whether a feature that works without tools can work in this chat right now. Absent means it can. */
  ready?: (key: string, context: TurnContext) => boolean
}

const switchOn = (context: TurnContext, key: string) => context.settings[key]?.value === true

/** On when the switch is on and what the feature needs is here: a usable tool, or the install's own readiness. */
function featureOn(
  registry: ToolRegistry,
  context: TurnContext,
  feature: (typeof FEATURES)[number],
  options: ListOptions
): boolean {
  if (!switchOn(context, feature.key)) return false
  if (feature.key === 'features.contextChaining' && !chainingOn(context.settings, context.chat.type)) return false
  // Mute stops post media (docs/trd/media-pipelines.md#autofetch).
  if (feature.key === 'features.autofetch' && context.settings['muted']?.value) return false
  // Identification looks at pictures that media intake took in, watched or not.
  if (feature.key === 'features.identify' && !switchOn(context, 'features.media')) return false
  if (!(options.ready?.(feature.key, context) ?? true)) return false
  if (!feature.tools) return true
  return registry.all().some((def) => def.feature === feature.key && registry.enabled(def.name, context))
}

/**
 * Features a standalone install never serves, so `/list` and `/help` leave them out
 * (docs/trd/tools.md#direct-command-answers).
 */
export const STANDALONE_UNLISTED: ReadonlySet<string> = new Set([
  'features.autofetch',
  'features.agents',
  'features.voice',
  'features.contextChaining',
  'features.identify',
  'features.research',
  'features.lessons',
  'features.feedback',
  'features.owner'
])

/** The feature keys `/list` describes. */
export const LISTED_FEATURES: readonly string[] = FEATURES.map((feature) => feature.key)

/** May `/help` show a command of this feature here? The same install readiness as `/list`. */
function commandServed(feature: string | undefined, context: TurnContext, options: ListOptions): boolean {
  if (!feature) return true
  if (options.unsupported?.has(feature)) return false
  return options.ready?.(feature, context) ?? true
}

export function listTool(
  registry: ToolRegistry,
  options: ListOptions = {}
): ToolDefinition<z.infer<typeof emptySchema>> {
  return {
    name: 'list',
    description: 'Says what AIRA can do in this chat.',
    schema: emptySchema,
    mode: 'explicit',
    mutates: false,
    command: {
      names: ['list'],
      kind: 'direct',
      usage: '/list',
      directArgs: () => ({})
    },
    handler(_args, context) {
      const on: { label: string; text: string }[] = []
      const off: string[] = []
      for (const feature of FEATURES) {
        if (options.unsupported?.has(feature.key)) continue
        if (feature.key === 'features.contextChaining' && context.chat.type !== 'group') continue
        if (featureOn(registry, context, feature, options)) on.push({ label: feature.label, text: feature.text })
        else if (!feature.hiddenWhenOff) off.push(feature.label)
      }
      return { ok: true, data: { on, off } }
    }
  }
}
