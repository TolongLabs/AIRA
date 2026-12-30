import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { DashboardSettingsStore } from '../../scripts/dashboard-settings-store.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

const down = { available: false, status: 'Runner unavailable' }
function setup() {
  const root = tmpDir('host-settings-')
  const c = testConfig()
  c.gateway.hostDataDir = '/synthetic/data'
  c.llm.main.model = 'synthetic-model'
  c.llm.main.baseUrl = 'https://synthetic.invalid/v1'
  c.llm.main.provider = 'openai-compatible'
  writeFileSync(join(root, 'config.yml'), '# retain this comment\n' + stringify(c))
  writeFileSync(join(root, '.env'), "OTHER='first\nLLM_API_KEY=inside\nlast'\nLLM_API_KEY=fixture-old-key\n")
  return { root, store: new DashboardSettingsStore(root, Buffer.from('synthetic-owner-token')) }
}
describe('host deployment settings', () => {
  it('saves validated values, refuses stale writes and restores the last active files on failed activation', async () => {
    const { root, store } = setup()
    const original = readFileSync(join(root, 'config.yml'), 'utf8')
    const rev = store.snapshot(down).revision
    expect(() => store.save({ revision: rev, group: 'memory', changes: { recallTokenBudget: -1 } }, down)).toThrow(
      /validation/
    )
    store.save({ revision: rev, group: 'memory', changes: { recallTokenBudget: 373 } }, down)
    const saved = store.snapshot(down)
    expect(saved.fields.memory!.recallTokenBudget!.value).toBe(373)
    expect(saved.state).toBe('pending')
    expect(readFileSync(join(root, 'config.yml'), 'utf8')).toContain('# retain this comment')
    expect(() => store.save({ revision: rev, group: 'memory', changes: { enabled: 'off' } }, down)).toThrow(/changed/)
    let calls = 0
    await expect(
      store.apply(saved.revision, async () => {
        if (calls++ === 0) throw Error()
      })
    ).rejects.toThrow(/restored/)
    expect(calls).toBe(2)
    expect(readFileSync(join(root, 'config.yml'), 'utf8')).toBe(original)
    expect(store.snapshot(down).state).toBe('restored')
  })
  it('reports an Apply as under way from the moment it is accepted, for its own revision only', async () => {
    const { store } = setup()
    const { revision } = store.snapshot(down)
    // Nothing waits for an Apply, so preparing one changes nothing.
    expect(store.snapshot(down, { revision }).state).toBe('current')
    store.save({ revision, group: 'memory', changes: { recallTokenBudget: 373 } }, down)
    const saved = store.snapshot(down)
    expect(store.snapshot(down, saved).state).toBe('applying')
    expect(store.snapshot(down, { revision }).state).toBe('pending')
    await store.apply(saved.revision, async () => {})
    expect(store.snapshot(down, saved).state).toBe('current')
  })
  it('finishes a rollback that a restart interrupted, and reports no Apply that nothing works on', async () => {
    const { root, store } = setup()
    const original = readFileSync(join(root, 'config.yml'), 'utf8')
    store.save({ revision: store.snapshot(down).revision, group: 'memory', changes: { recallTokenBudget: 373 } }, down)
    const saved = store.snapshot(down)
    let calls = 0
    let interrupted = () => {}
    const reached = new Promise<void>((done) => (interrupted = done))
    // The new settings do not become healthy, and the service stops while the earlier ones start again.
    void store.apply(saved.revision, () => {
      if (calls++ === 0) return Promise.reject(Error())
      interrupted()
      return new Promise(() => {})
    })
    await reached
    const next = new DashboardSettingsStore(root, Buffer.from('synthetic-owner-token'))
    expect(next.snapshot(down, {}).state).toBe('applying')
    expect(next.snapshot(down).state).toBe('failed')
    expect(next.interrupted()).toBe(true)
    let recreated = 0
    await expect(next.resume(async () => void recreated++)).rejects.toThrow(/restored/)
    expect(recreated).toBe(1)
    expect(next.snapshot(down).state).toBe('restored')
    expect(readFileSync(join(root, 'config.yml'), 'utf8')).toBe(original)
  })
  it('never puts earlier files over a repair that was made while the service was down', async () => {
    const { root, store } = setup()
    const path = join(root, 'config.yml')
    store.save({ revision: store.snapshot(down).revision, group: 'memory', changes: { recallTokenBudget: 373 } }, down)
    let calls = 0
    let interrupted = () => {}
    const reached = new Promise<void>((done) => (interrupted = done))
    void store.apply(store.snapshot(down).revision, () => {
      if (calls++ === 0) return Promise.reject(Error())
      interrupted()
      return new Promise(() => {})
    })
    await reached
    const repair = readFileSync(path, 'utf8') + '# repaired by hand\n'
    writeFileSync(path, repair)
    const next = new DashboardSettingsStore(root, Buffer.from('synthetic-owner-token'))
    let recreated = 0
    await expect(next.resume(async () => void recreated++)).rejects.toThrow(/attention/)
    expect(readFileSync(path, 'utf8')).toBe(repair)
    expect(recreated).toBe(0)
    expect(next.interrupted()).toBe(false)
    expect(next.snapshot(down).state).toBe('failed')
  })
  it('never puts earlier files over a repair that was made while the new settings started', async () => {
    const { root, store } = setup()
    const path = join(root, 'config.yml')
    store.save({ revision: store.snapshot(down).revision, group: 'memory', changes: { recallTokenBudget: 373 } }, down)
    const repair = readFileSync(path, 'utf8') + '# repaired by hand\n'
    let calls = 0
    const apply = store.apply(store.snapshot(down).revision, async () => {
      calls++
      writeFileSync(path, repair)
      throw Error()
    })
    await expect(apply).rejects.toThrow(/attention/)
    expect(calls).toBe(1)
    expect(readFileSync(path, 'utf8')).toBe(repair)
    expect(store.snapshot(down).state).toBe('failed')
  })
  it.each(['.env', 'config.yml.previous'])(
    'ends a rollback as failed when %s changed while the service was down',
    async (changed) => {
      const { root, store } = setup()
      const original = readFileSync(join(root, 'config.yml'), 'utf8')
      store.save(
        { revision: store.snapshot(down).revision, group: 'memory', changes: { recallTokenBudget: 373 } },
        down
      )
      let calls = 0
      let interrupted = () => {}
      const reached = new Promise<void>((done) => (interrupted = done))
      void store.apply(store.snapshot(down).revision, () => {
        if (calls++ === 0) return Promise.reject(Error())
        interrupted()
        return new Promise(() => {})
      })
      await reached
      const path = changed === '.env' ? join(root, changed) : join(store.dir, changed)
      const edited = readFileSync(path, 'utf8') + '# changed by hand\n'
      writeFileSync(path, edited)
      const next = new DashboardSettingsStore(root, Buffer.from('synthetic-owner-token'))
      let recreated = 0
      await expect(next.resume(async () => void recreated++)).rejects.toThrow(/attention/)
      expect(recreated).toBe(0)
      expect(readFileSync(path, 'utf8')).toBe(edited)
      expect(readFileSync(join(root, 'config.yml'), 'utf8')).toBe(original)
      expect(next.snapshot(down).state).toBe('failed')
    }
  )
  it.each(['.env', 'config.yml'] as const)(
    'does not call the earlier settings restored when %s changed while they started',
    async (changed) => {
      const { root, store } = setup()
      store.save(
        { revision: store.snapshot(down).revision, group: 'memory', changes: { recallTokenBudget: 373 } },
        down
      )
      const path = join(root, changed)
      let calls = 0
      let edited = ''
      const apply = store.apply(store.snapshot(down).revision, async () => {
        if (calls++ === 0) throw Error()
        edited = readFileSync(path, 'utf8') + '# changed by hand\n'
        writeFileSync(path, edited)
      })
      await expect(apply).rejects.toThrow(/attention/)
      expect(calls).toBe(2)
      expect(readFileSync(path, 'utf8')).toBe(edited)
      expect(store.snapshot(down).state).toBe('failed')
    }
  )
  it('resumes an Apply that a restart interrupted, and nothing else', async () => {
    const { root, store } = setup()
    let recreated = 0
    const recreate = async () => void recreated++
    await store.resume(recreate)
    store.save({ revision: store.snapshot(down).revision, group: 'memory', changes: { recallTokenBudget: 373 } }, down)
    expect(store.interrupted()).toBe(false)
    await store.resume(recreate)
    expect(recreated).toBe(0)
    const saved = store.snapshot(down)
    void store.apply(saved.revision, () => new Promise(() => {}))
    const next = new DashboardSettingsStore(root, Buffer.from('synthetic-owner-token'))
    await next.resume(recreate)
    expect(recreated).toBe(1)
    expect(next.snapshot(down)).toMatchObject({ state: 'current', revision: saved.revision })
  })
  it('replaces and clears one credential without echoing values, disturbing a multiline neighbor, or accepting arbitrary names', async () => {
    const { root, store } = setup()
    const first = store.snapshot(down)
    expect(JSON.stringify(first)).not.toContain('fixture-old-key')
    expect(() => store.save({ revision: first.revision, credential: 'UNLISTED', replacement: 'x' }, down)).toThrow()
    const next = 'fictional$two"parts'
    store.save({ revision: first.revision, credential: 'LLM_API_KEY', replacement: next }, down)
    const snap = store.snapshot(down)
    expect(JSON.stringify(snap)).not.toContain(next)
    expect(snap.credentials.find((c) => c.name === 'LLM_API_KEY')?.present).toBe(true)
    expect(readFileSync(join(root, '.env'), 'utf8')).toContain("OTHER='first\nLLM_API_KEY=inside\nlast'")
    expect(statSync(join(root, '.env')).mode & 0o777).toBe(0o600)
    store.save({ revision: snap.revision, credential: 'LLM_API_KEY', replacement: '' }, down)
    const cleared = store.snapshot(down)
    expect(cleared.credentials.find((c) => c.name === 'LLM_API_KEY')?.present).toBe(false)
    await store.apply(cleared.revision, async () => {})
    expect(store.snapshot(down).state).toBe('current')
  })
  it('checks availability for either role on the server and prevents both roles selecting the same wrapper', () => {
    for (const key of ['transport', 'fallbackTransport']) {
      const { store } = setup()
      const revision = store.snapshot(down).revision
      expect(() => store.save({ revision, group: 'llm', changes: { [key]: 'subscription' } }, down)).toThrow(
        /unavailable/
      )
      store.save(
        { revision, group: 'llm', changes: { [key]: 'subscription' } },
        { available: true, status: 'Available' }
      )
      const next = store.snapshot(down)
      expect(next.fields.llm![key]!.value).toBe('subscription')
      expect(() =>
        store.save(
          {
            revision: next.revision,
            group: 'llm',
            changes: { transport: 'subscription', fallbackTransport: 'subscription' }
          },
          { available: true, status: 'Available' }
        )
      ).toThrow()
    }
  })
})
