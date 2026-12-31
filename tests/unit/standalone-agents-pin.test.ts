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

it('still approves the pair of every release', () => {
  const v190 = '5b1a9ae69948993180e591abfb4115a8e2adfc59581343d492efdfb5b80ffc06'
  expect(VERIFIED_STANDALONE_AGENTS_HELPERS).toContain(v190)
  expect(readFileSync('deploy/gateway/standalone_agents_patch.py', 'utf8')).toContain(v190)
})
