import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { airaCommands, readDocument } from '../support/documents.js'
import { tmpDir } from '../support/tmp.js'

// docs/trd/deployment.md#public-installation-path
const URL = 'https://github.com/TolongLabs/AIRA.git'
const install = (tag: string) => `git clone --branch ${tag} ${URL}\ncd AIRA\n./aira setup\n`

const JUDGE = `
import contextlib, io, json, sys
sys.path.insert(0, sys.argv[1])
from cli.main import build_parser
verdicts = []
for argv in json.load(sys.stdin):
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            build_parser().parse_args(argv)
            verdicts.append(True)
        except SystemExit as stop:
            # Help exits before the rest is judged, so only words may precede it.
            words = not any(word.startswith("-") for word in argv[:-1])
            verdicts.append(stop.code == 0 and argv[-1] in ("--help", "--version") and words)
        except Exception:
            verdicts.append(False)
print(json.dumps(verdicts))
`

/** What the documents say that the release does not do. An empty list is a pass. */
function problems(readme: string, guide: string, judge: (tag: string, commands: string[][]) => boolean[]): string[] {
  const found: string[] = []
  const tag = /--branch (v\d+\.\d+\.\d+) /.exec(readme)?.[1] ?? 'no release tag'
  for (const [name, text, section] of [
    ['README.md', readme, 'Quick Setup'],
    ['docs/INSTALL.md', guide, 'Install and Open the Dashboard']
  ] as const) {
    const document = readDocument(text)
    found.push(...document.htmlCode.map(() => `${name}: code in raw HTML`))
    const first = document.snippets.find((snippet) => snippet.block && snippet.headings.includes(section))
    if (first?.code !== install(tag)) found.push(`${name}: the first install block is not exact`)
    const commands = document.snippets.flatMap((snippet) => airaCommands(snippet.code))
    const verdicts = judge(tag, commands)
    // Only the guide may name a command that the release lacks, and only with the marking of that release.
    const applies = (key: string) =>
      key === tag || (key.startsWith('<=') && tag.localeCompare(key.slice(2), 'en', { numeric: true }) <= 0)
    const marked =
      name === 'README.md'
        ? []
        : Object.entries(document.unreleased).flatMap(([key, commands]) => (applies(key) ? commands : []))
    commands.forEach((command, index) => {
      const words = command.join(' ')
      const exempt = marked.some((entry) => words === entry || words.startsWith(`${entry} `))
      if (!verdicts[index] && !exempt) found.push(`${name}: aira ${words}`)
    })
  }
  return found
}

function releaseParser(tag: string): string {
  const dir = tmpDir('aira-release-cli-')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', timeout: 30_000 })
  git('init', '-q')
  git('fetch', '-q', '--depth=1', URL, `refs/tags/${tag}`)
  git('checkout', '-q', 'FETCH_HEAD', '--', 'deploy/cli')
  return join(dir, 'deploy')
}

describe('install documents', () => {
  it('name only commands that the published release has', () => {
    let parser: string | undefined
    const judge = (tag: string, commands: string[][]) => {
      parser ??= releaseParser(tag)
      const args = ['-I', '-B', '-c', JUDGE, parser]
      return JSON.parse(execFileSync('python3', args, { input: JSON.stringify(commands), encoding: 'utf8' }))
    }
    const text = (path: string) => readFileSync(path, 'utf8')
    expect(problems(text('README.md'), text('docs/INSTALL.md'), judge)).toEqual([])
  }, 90_000)
})

describe('document reader', () => {
  const known = (_tag: string, commands: string[][]) => commands.map(([first]) => first === 'setup' || first === 'logs')
  const fence = '```'
  const good = `${fence}sh\n${install('v1.8.0')}${fence}\n`
  const check = ({ readme = good, guide = good, after = '' }) =>
    problems(
      `### Quick Setup\n\n${readme}\n### Later\n\n${after}\n`,
      `## Install and Open the Dashboard\n\n${guide}\n## Versions\n\n**Not in v1.8.0:** \`login\` and \`agents setup\`.\n`,
      known
    )

  it('accepts documents of this shape', () => {
    expect(
      check({ guide: `${good}\nRun \`aira login --new\`, then \`aira agents setup\` and \`aira logs\`.\n` })
    ).toEqual([])
  })

  it.each([
    ['an indented block inside a list', '1. First:\n\n       aira nope\n'],
    ['a fence inside a list', `- First:\n\n  ${fence}sh\n  aira nope\n  ${fence}\n`],
    ['a wrapped list line', '- Run it with `aira\n  nope` now.\n'],
    ['a tilde fence', '~~~\naira nope\n~~~\n'],
    ['an HTML comment inside a fence', `${fence}sh\ncd AIRA\n<!-- aira nope -->\n${fence}\n`],
    ['a comment that opens inside a fence', `${fence}text\n<!--\n${fence}\n\nRun \`aira nope\`. -->\n`],
    ['a quoted block', `> ${fence}\n> aira nope\n> ${fence}\n`],
    ['a stray backtick', 'A stray ` mark.\n\nRun `aira nope` now.\n'],
    ['a table cell', '| A | B |\n| --- | --- |\n| `aira logs` | `aira nope` |\n'],
    ['an unclosed fence', `${fence}text\naira nope\n`],
    ['another path and a prompt', `${fence}\n$ sudo ~/AIRA/aira nope\n${fence}\n`],
    ['a second command on the line', '`aira logs && aira nope`\n'],
    ['a line after a comment', `${fence}\naira logs # first; aira ignored\naira nope\n${fence}\n`],
    ['a command substitution', '`cd "$(~/bin/aira nope)"`\n'],
    ['a continued line', `${fence}\naira \\\n  nope\n${fence}\n`]
  ])('finds a wrong command in %s', (_name, after) => {
    expect(check({ after })).toEqual([expect.stringMatching(/^README\.md: aira nope/)])
  })

  it('does not accept a marked command in the README', () => {
    expect(check({ after: 'Run `aira login`.' })).toEqual(['README.md: aira login'])
  })

  it('exempts only what the marking lists, for its own release', () => {
    const guide = (text: string) => check({ guide: `${good}\n${text}\n` })
    expect(guide('`aira agents remove`')).toEqual(['docs/INSTALL.md: aira agents remove'])
    expect(guide('**Not in v1.7.0:** `nope`.\n\n`aira nope`')).toEqual(['docs/INSTALL.md: aira nope'])
    expect(guide('**Not in v1.8.0:** `other`. Run `aira nope`.')).toEqual(['docs/INSTALL.md: aira nope'])
    expect(guide('<!-- **Not in v1.8.0:** `nope`. -->\n\n`aira nope`')).toEqual(['docs/INSTALL.md: aira nope'])
  })

  it('exempts an older release through a marking that names it or a later one', () => {
    const guide = (text: string) => check({ guide: `${good}\n${text}\n` })
    expect(guide('**Not in v1.8.0 or earlier:** `nope`.\n\n`aira nope`')).toEqual([])
    expect(guide('**Not in v1.11.0 or earlier:** `nope`.\n\n`aira nope`')).toEqual([])
    expect(guide('**Not in v1.7.9 or earlier:** `nope`.\n\n`aira nope`')).toEqual(['docs/INSTALL.md: aira nope'])
  })

  it.each([
    ['another version', good.replace('v1.8.0', 'v1.7.0')],
    ['a missing line', good.replace('cd AIRA\n', '')],
    ['a comment in it', good.replace('cd AIRA', 'cd AIRA <!-- the checkout -->')],
    ['an earlier block', `    aira setup\n\n${good}`],
    ['no block at all', 'Nothing.\n']
  ])('refuses an install block with %s', (_name, guide) => {
    expect(check({ guide })).toContain('docs/INSTALL.md: the first install block is not exact')
  })

  it('refuses code in raw HTML and ignores a drawing of the tree', () => {
    expect(check({ after: '<pre>\naira nope\n</pre>\n' })).toEqual(['README.md: code in raw HTML'])
    expect(check({ after: `${fence}\n├── aira    launcher\n${fence}\n` })).toEqual([])
  })
})
