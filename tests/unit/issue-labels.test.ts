// Every issue gets a type label (docs/references/git-workflow.md#issues). Runs the workflow's own script with a stub `gh`.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { tmpDir } from '../support/tmp.js'

const TYPES = ['type:feature', 'type:bug', 'type:chore']
const workflow = parse(readFileSync('.github/workflows/assign-issues.yml', 'utf8'))
const step = workflow.jobs.label?.steps[0]

/** The labels that the step adds to an issue with this title and these labels. */
function added(title: string, labels: string[] = []) {
  const dir = tmpDir('aira-labels-')
  const log = join(dir, 'added')
  // A read answers with the issue's labels, one on each line. A write is logged.
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/bash\nif [ "$2" = -X ]; then printf '%s\\n' "$6" >> '${log}'; elif [ "$LABELS" = FAIL ]; then exit 1; else printf '%s' "$LABELS"; fi\n`
  )
  chmodSync(join(dir, 'gh'), 0o755)
  execFileSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      GH_REPO: 'o/r',
      ISSUE_NUMBER: '7',
      TITLE: title,
      LABELS: labels.join('\n')
    }
  })
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
}

describe('the type label of an issue', () => {
  it.each([
    ['feat(site): add a page', 'type:feature'],
    ['feat(api)!: drop the old envelope', 'type:feature'],
    ['fix(auth): refuse an expired token', 'type:bug'],
    ['fix: stop a crash', 'type:bug'],
    ['docs(runbook): rehearse the restore', 'type:chore'],
    ['test(install): prove updates on arm64', 'type:chore'],
    ['ci(release): keep reviews finite', 'type:chore'],
    ...['build', 'chore', 'perf', 'refactor', 'revert', 'style'].map((type) => [`${type}: y`, 'type:chore'])
  ])('comes from the title: %s', (title, label) => {
    expect(added(title)).toEqual([`labels[]=${label}`])
  })

  it('stays as its author chose it', () => {
    expect(added('fix(cli): tidy a hint', ['needs-triage', 'type:chore'])).toEqual([])
    expect(added('fix(cli): tidy a hint', ['needs-triage'])).toEqual(['labels[]=type:bug'])
  })

  it('is not guessed from a title without a type, which needs triage', () => {
    for (const title of ['It is broken', 'fixed: a thing', 'fix(x) no colon', '$(touch x)', 'fix(`id`'])
      expect(added(title)).toEqual(['labels[]=needs-triage'])
  })

  it('is not added when the labels cannot be read', () => {
    expect(() => added('fix(x): y', ['FAIL'])).toThrow()
  })

  it('reads the title as data only', () => {
    expect(step.run).not.toContain('${{')
    expect(added('fix(x): $(exit 9) `exit 9` "; exit 9')).toEqual(['labels[]=type:bug'])
  })

  it('has the same name in every issue form', () => {
    const forms = readdirSync('.github/ISSUE_TEMPLATE').filter((name) => name !== 'config.yml')
    const used = forms.map((name) => {
      const form = parse(readFileSync(join('.github/ISSUE_TEMPLATE', name), 'utf8'))
      const types = form.labels.filter((label: string) => label.startsWith('type:'))
      expect(added(`${form.title.split('(')[0]}(x): y`)).toEqual([`labels[]=${types[0]}`])
      return types
    })
    expect(used.flat().sort()).toEqual([...TYPES].sort())
  })
})
