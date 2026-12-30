import { describe, expect, it } from 'vitest'
import examples from '../../deploy/gateway/tests/agent-text-examples.json' with { type: 'json' }
import { decision } from '../../src/agents/approvals.js'
import { isPrivateText, readCommand } from '../../src/agents/commands.js'

/** The standalone gateway adapter is tested against the same file (docs/trd/agents.md#standalone-transport). */
describe('agent text the gateway adapter must hold', () => {
  it.each(examples.commands)('reads $text as the adapter examples say', ({ text, core, held }) => {
    const { command, login } = readCommand(text)
    expect(login ? 'login' : command ? 'dev' : null).toBe(core)
    if (core) expect(held).toBe(true)
  })

  it.each(examples.private)('judges $text private as the adapter does', (row) => {
    expect(isPrivateText(row.text)).toBe(row.private)
  })

  it('takes exactly the complete decisions', () => {
    for (const text of examples.decisions.complete) expect([text, !!decision(text)]).toEqual([text, true])
    for (const text of examples.decisions.ordinary) expect([text, !!decision(text)]).toEqual([text, false])
  })
})
