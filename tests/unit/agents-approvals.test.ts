import { expect, it } from 'vitest'
import { decision } from '../../src/agents/approvals.js'

it.each([
  '1',
  '1. Yes, send it',
  'yeah 👍',
  'YES!',
  'yeSSS',
  'Sure, send it',
  'go ahead',
  'ok',
  'please do it',
  '👍🏽',
  '✅',
  'boleh',
  'yes pls 🙏'
])('classifies %s as send', (reply) => {
  expect(decision(reply)).toBe('send')
})

it.each([
  '2',
  '2. No, cancel',
  'no 👎',
  'NO thanks!',
  'cancel it',
  'nah',
  'NO, CANCEL',
  'don’t send it',
  'batal',
  '👎',
  '❌'
])('classifies %s as cancel', (reply) => {
  expect(decision(reply)).toBe('cancel')
})

it.each(['yes?', '1 no', 'no 👍', 'yes 👎', 'yes, but wait', '2 yes', '1 2'])(
  'asks for clarification on %s',
  (reply) => {
    expect(decision(reply)).toBe('unclear')
  }
)
it.each(['what is the weather?', 'tell me more', 'yesterday', '1st', 'okayish'])(
  'leaves %s in ordinary chat',
  (reply) => {
    expect(decision(reply)).toBeUndefined()
  }
)
