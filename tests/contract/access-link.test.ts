import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createWhatsAppLink, type LinkOptions } from '../../src/whatsapp/link.js'
import { tmpDir } from '../support/tmp.js'

// What the link decides for the access routes (docs/trd/access-requests.md#runtime-connection). Invented values only.

const BUNDLE = 'b'.repeat(64)
const ACCOUNT = '12345678901'
const GRANT = { kind: 'dm', address: '1234567@s.whatsapp.net', lid: null, epoch: 1, cutoff: 1 } as const

function linked(access: LinkOptions['access'] = () => ({ grants: [GRANT], commands: [] })) {
  const root = tmpDir('aira-access-link-')
  let at = 0
  const link = createWhatsAppLink({ dataRoot: root, bundleId: BUNDLE, buildSha: 'x', monotonic: () => at, access })
  at += 10_000
  const runtimeId = randomUUID()
  let seq = 0
  let session: string | null = null
  const sync = (over: Record<string, unknown> = {}) =>
    link.sync({
      schemaVersion: 3,
      runtimeId,
      seq: ++seq,
      bundleId: BUNDLE,
      buildSha: 'x',
      phase: 'idle',
      session,
      account: null,
      connected: false,
      attemptId: null,
      generation: null,
      capabilities: ['admission'],
      ...over
    })
  sync()
  const { attemptId, generation } = link.pair({ expectedGeneration: 0 })
  sync({ phase: 'pairing', attemptId, generation })
  link.event({ schemaVersion: 3, runtimeId, attemptId, generation, type: 'linked', account: ACCOUNT })
  link.confirm({ attemptId })
  session = attemptId
  return { link, sync, runtimeId, generation, advance: (ms: number) => (at += ms) }
}

describe('link and admission', () => {
  it('answers run, with access, only to the capability admission alone', () => {
    const f = linked()
    for (const capabilities of [undefined, [], ['groups'], ['admission', 'groups'], ['admission', 'admission']]) {
      const answer = f.sync({ capabilities })
      expect(answer.desired, String(capabilities)).toBe('idle')
      expect(answer).not.toHaveProperty('access')
    }
    expect(f.sync()).toMatchObject({
      desired: 'run',
      access: { generation: f.generation, grants: [GRANT], commands: [] }
    })
  })

  it('keeps running without access when the core cannot name the grants', () => {
    const f = linked(() => {
      throw new Error('store')
    })
    expect(f.sync()).toMatchObject({ desired: 'run' })
    expect(f.sync()).not.toHaveProperty('access')
  })

  it('admits only the current, fresh and judged runtime with the generation of the binding', () => {
    const f = linked()
    f.sync()
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('ok')
    expect(f.link.admits(randomUUID(), f.generation)).toBe('runtime_conflict')
    expect(f.link.admits(f.runtimeId, f.generation + 1)).toBe('stale_binding')
    f.advance(10_000)
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('runtime_conflict')
    f.sync()
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('ok')
    // A synchronization that cannot be read overtakes the judged one.
    expect(() => f.sync({ extra: true })).toThrow()
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('stale_binding')
    f.sync()
    f.link.unlink({ expectedGeneration: f.generation })
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('stale_binding')
  })

  it('names the binding with its own generation, ready only while the link is', () => {
    const f = linked()
    expect(f.link.binding()).toMatchObject({ account: ACCOUNT, generation: f.generation, ready: true })
    f.link.unlink({ expectedGeneration: f.generation })
    expect(f.link.binding()).toBeUndefined()
  })
})
