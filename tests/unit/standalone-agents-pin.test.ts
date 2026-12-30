import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { VERIFIED_STANDALONE_AGENTS_HELPERS } from '../../src/gateway/standalone-agents-pin.js'

it('approves the shipped agents helper pair', () => {
  const file = (name: string) => readFileSync(`deploy/gateway/${name}`)
  const digest = createHash('sha256')
    .update(file('aira_agents.py'))
    .update('\0')
    .update(file('standalone_agents_adapter.py'))
    .digest('hex')
  expect(VERIFIED_STANDALONE_AGENTS_HELPERS).toContain(digest)
  expect(readFileSync('deploy/gateway/standalone_agents_patch.py', 'utf8')).toContain(digest)
})
