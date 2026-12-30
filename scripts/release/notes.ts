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

// The timer updater reads every line of the release body, so a stray one anywhere would make it skip the release.
const updaterLines = (text: string) => text.split(/\r?\n/).filter((line) => /^\s*manual(:|\s*$)/i.test(line))

/** Either exactly `None.`, or every line the updater would act on is a `Manual:` line under Operator Action. */
function operatorAction(text: string, action: string): boolean {
  const declared = action.split('\n').filter((line) => /^Manual: \S/.test(line))
  const all = updaterLines(text)
  if (action === 'None.') return all.length === 0
  return declared.length > 0 && all.length === declared.length && !/^None\.$/m.test(action)
}

/** Whether valid notes tell the operator to act. */
export const requiresOperator = (text: string) => /^Manual: \S/m.test(sections(text).get('Operator Action') ?? '')
