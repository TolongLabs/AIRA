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
  /** A synchronization of a `run` bridge that is connected and has shown the bound account. */
  const running = (over: Record<string, unknown> = {}) =>
    sync({
      phase: 'running',
      account: { id: ACCOUNT, attemptId, generation },
      connected: true,
      attemptId,
      generation,
      ...over
    })
  return { link, sync, running, runtimeId, attemptId, generation, advance: (ms: number) => (at += ms) }
}

describe('link and admission', () => {
  it('answers run, with access, only to a known list of capabilities', () => {
    const f = linked()
    for (const capabilities of [
      undefined,
      [],
      ['groups'],
      ['groups', 'admission'],
      ['admission', 'admission'],
      ['admission,groups']
    ]) {
      const answer = f.sync({ capabilities })
      expect(answer.desired, String(capabilities)).toBe('idle')
      expect(answer).not.toHaveProperty('access')
    }
    expect(f.running()).toMatchObject({
      desired: 'run',
      access: { generation: f.generation, grants: [GRANT], commands: [] }
    })
  })

  it('names no grant and admits nothing until this bridge has shown the bound account', () => {
    const f = linked()
    const { attemptId, generation } = f
    const account = { id: ACCOUNT, attemptId, generation }
    for (const [name, over] of [
      ['no bridge', { phase: 'idle' }],
      ['no account yet', { account: null }],
      ['not connected', { connected: false }],
      ['an account of an earlier generation', { account: { ...account, generation: generation - 1 } }],
      ['another generation', { generation: generation - 1 }],
      ['another attempt', { attemptId: randomUUID() }]
    ] as const) {
      // The bridge may start: only what it could answer is withheld.
      const answer = f.running(over)
      expect(answer.desired, name).toBe('run')
      expect(answer, name).not.toHaveProperty('access')
      expect(f.link.admits(f.runtimeId, f.generation), name).toBe('stale_binding')
    }
    expect(f.running()).toHaveProperty('access')
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('ok')
  })

  it('keeps running without access when the core cannot name the grants', () => {
    const f = linked(() => {
      throw new Error('store')
    })
    expect(f.running()).toMatchObject({ desired: 'run' })
    expect(f.running()).not.toHaveProperty('access')
  })

  it('admits only the current, fresh and judged runtime with the generation of the binding', () => {
    const f = linked()
    f.running()
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('ok')
    expect(f.link.admits(randomUUID(), f.generation)).toBe('runtime_conflict')
    expect(f.link.admits(f.runtimeId, f.generation + 1)).toBe('stale_binding')
    f.advance(10_000)
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('runtime_conflict')
    f.running()
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('ok')
    // A synchronization that cannot be read overtakes the judged one.
    expect(() => f.running({ extra: true })).toThrow()
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('stale_binding')
    f.running()
    f.link.unlink({ expectedGeneration: f.generation })
    expect(f.link.admits(f.runtimeId, f.generation)).toBe('stale_binding')
  })

  it('supports groups only while the runtime that names them could be given grants', () => {
    const f = linked()
    const capabilities = ['admission', 'groups']
    f.running({ capabilities })
    expect(f.link.binding()).toMatchObject({ groups: true, supportsGroups: true })
    f.advance(10_000)
    expect(f.link.binding()).toMatchObject({ groups: false, supportsGroups: true })
    f.running({ capabilities })
    expect(f.link.binding()).toMatchObject({ groups: true })
    f.running({ capabilities, connected: false })
    expect(f.link.binding()).toMatchObject({ groups: false, supportsGroups: true })
  })

  it('names the binding with its own generation, ready only while the link is', () => {
    const f = linked()
    expect(f.link.binding()).toMatchObject({ account: ACCOUNT, generation: f.generation, ready: true })
    f.link.unlink({ expectedGeneration: f.generation })
    expect(f.link.binding()).toBeUndefined()
  })
})
