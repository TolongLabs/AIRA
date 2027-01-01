import { z } from 'zod'

/** The hand-written release notes (docs/releases/README.md). `cut.ts` and `promote.ts` share this validator. */

export const NOTES_SECTIONS = [
  'Impact',
  'Fixes',
  'Compatibility',
  'Limitations',
  'Migration',
  'Backup',
  'Recovery',
  'Operator Action',
  'Evidence'
] as const

export const notesPath = (version: string) => `docs/releases/${version}.md`

/** Section bodies by `## ` heading, with HTML comments removed. The text before the first one is under ''. */
function sections(text: string): Map<string, string> {
  const found = new Map<string, string[]>([['', []]])
  let current = found.get('')!
  for (const line of text.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)) {
    const heading = /^## (.+?)\s*$/.exec(line)?.[1]
    if (heading === undefined) {
      current.push(line)
      continue
    }
    current = found.get(heading) ?? []
    found.set(heading, current)
  }
  return new Map([...found].map(([name, lines]) => [name, lines.join('\n').trim()]))
}

/** Stable reason codes; empty when the notes are headed for `version`, dated and complete. */
export function notesProblems(text: string, version: string): string[] {
  const found = sections(text)
  const problems: string[] = []
  if (found.get('')!.split('\n')[0]!.trimEnd() !== `# AIRA ${version}`) problems.push('notes_heading')
  const date = /^- \*\*Date:\*\* (\S+)\s*$/m.exec(found.get('')!)?.[1]
  if (!z.iso.date().safeParse(date).success) problems.push('notes_undated')
  for (const name of NOTES_SECTIONS) {
    const slug = name.toLowerCase().replace(' ', '-')
    if (!found.has(name)) problems.push(`notes_section_missing:${slug}`)
    else if (!found.get(name)) problems.push(`notes_section_empty:${slug}`)
  }
  const action = found.get('Operator Action')
  if (action && !operatorAction(text, action)) problems.push('notes_operator_action')
  return problems
}

// A host reads every line of the release body, so a stray one anywhere would change what it does with the release.
const strayLines = (text: string) =>
  text.split(/\r?\n/).filter((line) => /^\s*(manual(:|\s*$)|afterwards:)/i.test(line))

const OPERATOR_LINE = /^(Manual|Afterwards): (.*\S)/

const declared = (action: string) =>
  action.split('\n').flatMap((line) => {
    const [, prefix, rest] = OPERATOR_LINE.exec(line) ?? []
    return prefix ? [{ prefix, rest: rest!.trim() }] : []
  })

/** Either exactly `None.`, or every line a host would act on is an operator line under Operator Action. */
function operatorAction(text: string, action: string): boolean {
  const lines = declared(action).length
  const all = strayLines(text).length
  if (action === 'None.') return all === 0
  return lines > 0 && all === lines && !/^None\.$/m.test(action)
}

/** The operator lines of valid notes without their prefix, as the release record carries them. */
export function operatorLines(text: string): { manual: string[]; afterwards: string[] } {
  const lines = declared(sections(text).get('Operator Action') ?? '')
  const of = (prefix: string) => lines.filter((line) => line.prefix === prefix).map((line) => line.rest)
  return { manual: of('Manual'), afterwards: of('Afterwards') }
}
