// Looks up and validates the prevention notes in `docs/MAINTAINING.md`. It reads that guide and the files a note
// cites; note text is only ever matched and printed, never run.
//   bun scripts/lessons.ts find <path or words...>
//   bun scripts/lessons.ts check [--today YYYY-MM-DD]

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const GUIDE = 'docs/MAINTAINING.md'
const FIELDS = ['Key', 'Trigger', 'Cause', 'Prevention', 'Check', 'Proof', 'Owner Role', 'Review By']
const FIELD = new RegExp(`^- (${FIELDS.join('|')}):(.*)$`)
const USAGE = 'usage: lessons.ts find <path or words...> | check [--today YYYY-MM-DD]'

type Note = { heading: string; line: number; fields: Map<string, string>; links: string[] }
export type Problem = { code: string; heading: string; line: number; detail: string }

/** A note is a `###` task that holds at least one note field. */
function parseNotes(markdown: string): Note[] {
  const sections: Note[] = []
  let current: Note | undefined
  for (const [index, text] of markdown.split(/\r?\n/).entries()) {
    if (/^#{1,3} /.test(text)) {
      current = undefined
      if (text.startsWith('### ')) {
        current = { heading: text.slice(4).trim(), line: index + 1, fields: new Map(), links: [] }
        sections.push(current)
      }
      continue
    }
    if (!current) continue
    const field = FIELD.exec(text)
    if (field) current.fields.set(field[1]!, field[2]!.trim())
    for (const link of text.matchAll(/\]\(([^)\s]+)\)/g)) current.links.push(link[1]!)
  }
  return sections.filter((section) => section.fields.size > 0)
}

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9._/-]+/)
    .map((word) => word.replace(/\.+$/, ''))
    .filter(Boolean)

/** Notes whose heading, Key and Trigger hold every word of the query. */
function find(notes: Note[], query: string) {
  const wanted = words(query)
  if (!wanted.length) return []
  return notes
    .filter((note) => {
      const held = new Set(words([note.heading, note.fields.get('Key'), note.fields.get('Trigger')].join(' ')))
      // A file is also known by its name alone.
      for (const word of held) held.add(word.split('/').at(-1)!)
      return wanted.every((word) => held.has(word))
    })
    .map(({ heading, line, fields }) => ({ heading, line, key: fields.get('Key'), check: fields.get('Check') }))
}

const isDate = (value: string) => {
  const time = Date.parse(`${value}T00:00:00Z`)
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value)
}

function check(notes: Note[], today: string, root: string): Problem[] {
  const problems: Problem[] = []
  const keys = new Set<string>()
  for (const { heading, line, fields, links } of notes) {
    const report = (code: string, detail: string) => problems.push({ code, heading, line, detail })
    for (const field of FIELDS) if (!fields.get(field)) report('missing_field', field)

    const key = fields.get('Key')?.toLowerCase()
    if (key) {
      if (keys.has(key)) report('duplicate_key', key)
      keys.add(key)
    }

    for (const link of links) {
      const path = link.split('#')[0]!
      if (!path || /^[a-z]+:/i.test(path)) continue
      if (!existsSync(join(root, dirname(GUIDE), path))) report('missing_link', path)
    }

    const cited = fields.get('Check')
    if (cited) {
      const [, file, title] = /^`([^`]+)` "(.+)"$/.exec(cited) ?? []
      if (!file || !title) report('bad_check', 'expected `test file` "test title"')
      else if (!existsSync(join(root, file))) report('missing_test_file', file)
      else {
        const source = readFileSync(join(root, file), 'utf8')
        if (!["'", '"', '`'].some((quote) => source.includes(`${quote}${title}${quote}`)))
          report('missing_test_title', title)
      }
    }

    const review = fields.get('Review By')
    if (review) {
      const date = /^\d{4}-\d{2}-\d{2}(?!\d)/.exec(review)?.[0]
      if (!date || !isDate(date)) report('bad_date', review)
      else if (date < today) report('expired', date)
    }
  }
  return problems
}

export function run(args: string[], root = process.cwd()): { code: 0 | 1 | 2; output: string } {
  const [command, ...rest] = args
  const usage = { code: 2 as const, output: USAGE }
  const notes = () => parseNotes(readFileSync(join(root, GUIDE), 'utf8'))
  if (command === 'find') {
    if (!rest.length) return usage
    return { code: 0, output: JSON.stringify(find(notes(), rest.join(' ')), null, 2) }
  }
  if (command !== 'check') return usage
  let today = new Date().toISOString().slice(0, 10)
  if (rest.length) {
    if (rest.length !== 2 || rest[0] !== '--today' || !isDate(rest[1]!)) return usage
    today = rest[1]!
  }
  const found = notes()
  const problems = check(found, today, root)
  return { code: problems.length ? 1 : 0, output: JSON.stringify({ notes: found.length, problems }, null, 2) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { code, output } = run(process.argv.slice(2))
  ;(code === 2 ? console.error : console.log)(output)
  process.exitCode = code
}
