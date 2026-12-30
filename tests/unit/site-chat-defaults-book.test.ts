import { describe, expect, it } from 'vitest'
import { type AccessOutcome, accessOutcomes, editorAfter } from '../../site/src/dashboard/chat-access-outcome.js'
import { type DefaultsSnapshot, type DefaultsView, defaultsBook } from '../../site/src/dashboard/chat-defaults-book.js'
import { bulkSummary, runRows, Unconfirmed } from '../../site/src/dashboard/selection-result.js'
import { type CoreCharacter, CoreError } from '../../site/src/lib/core.js'

const pack = (revision: string): CoreCharacter => ({
  id: 'sample',
  displayName: 'Sample',
  source: 'data',
  revision,
  languages: []
})
const snapshot = (revision: string): DefaultsSnapshot => ({ revision, values: {}, effective: {} })

/** A core whose reads are settled by hand and whose writes answer as `refuse` says. */
function page() {
  const reads: { resolve: (value: DefaultsSnapshot) => void; reject: (error: Error) => void }[] = []
  const writes: { key: string; value: unknown; characterRevision?: string }[] = []
  const state = { packs: [pack('r1')], refuse: undefined as CoreError | undefined, packReads: 0 }
  let view = {} as DefaultsView
  const book = defaultsBook(
    {
      load: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
      async save(key, value, _expected, characterRevision) {
        writes.push({ key, value, characterRevision })
        if (state.refuse) throw state.refuse
        return { changed: true }
      },
      async characters() {
        state.packReads++
        return state.packs
      }
    },
    (next) => {
      view = next
    },
    { done: () => undefined, failed: () => undefined }
  )
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  return {
    book,
    reads,
    writes,
    state,
    tick,
    view: () => view,
    async loaded(revision = 'v1') {
      void book.read()
      reads.at(-1)!.resolve(snapshot(revision))
      await tick()
    },
    /** A save whose follow-up read, if it makes one, answers with `after`. */
    async save(key: string, value: unknown, applied?: DefaultsView['drafts'][number], after = 'v2') {
      const before = reads.length
      const done = book.save(key, value, key === 'character' ? state.packs[0] : undefined, applied)
      await tick()
      if (reads.length > before) reads.at(-1)!.resolve(snapshot(after))
      await done
    }
  }
}

const stale = new CoreError(409, 'stale_revision', undefined, false, true)

describe('standalone Chat Defaults', () => {
  it('applies a character draft only to the reviewed pack, with its revision', async () => {
    const at = page()
    await at.loaded()
    at.state.refuse = stale
    await at.save('character', 'sample')
    at.state.refuse = undefined
    const draft = at.view().drafts[0]!
    at.state.packs = [pack('r2')]
    await at.save('character', 'sample', draft)
    expect(at.writes, 'the changed pack was written').toHaveLength(1)
    expect(at.view().drafts).toHaveLength(1)
    at.state.packs = [pack('r1')]
    await at.save('character', 'sample', draft)
    expect(at.writes[1]).toEqual({ key: 'character', value: 'sample', characterRevision: 'r1' })
    expect(at.view().drafts).toEqual([])
  })

  it('never shows an older read over a newer one', async () => {
    const at = page()
    await at.loaded()
    void at.book.read()
    void at.book.read()
    at.reads[2]!.resolve(snapshot('newer'))
    await at.tick()
    at.reads[1]!.resolve(snapshot('older'))
    await at.tick()
    expect(at.view().read.data?.revision).toBe('newer')
  })

  it('keeps the snapshot and reports a read that fails after an unconfirmed write', async () => {
    const at = page()
    await at.loaded()
    at.state.refuse = new CoreError(502, 'unconfirmed_write')
    const done = at.book.save('language', 'ms')
    await at.tick()
    at.reads.at(-1)!.reject(new Error('down'))
    await done
    expect(at.view().read.data?.revision).toBe('v1')
    expect(at.view().read.error).toBeDefined()
    await at.loaded('v3')
    expect(at.view().read.error).toBeUndefined()
  })

  it('keeps and settles drafts by key', async () => {
    const at = page()
    await at.loaded()
    at.state.refuse = stale
    await at.save('character', 'sample')
    await at.save('language', 'ms')
    expect(at.view().drafts.map((draft) => draft.key)).toEqual(['character', 'language'])
    at.state.refuse = undefined
    await at.save('language', 'en')
    expect(at.view().drafts.map((draft) => draft.key)).toEqual(['character'])
  })

  it('reads the characters again when the chosen pack is gone', async () => {
    const at = page()
    await at.loaded()
    at.state.refuse = new CoreError(400, 'unknown_character', undefined, false, true)
    await at.save('character', 'sample')
    expect(at.state.packReads).toBe(1)
  })
})

describe('the Chat Access editor', () => {
  it('follows the newest write of its value, a draft applied from the page included', () => {
    const told: AccessOutcome[] = []
    const outcomes = accessOutcomes((outcome) => told.push(outcome))
    const first = outcomes.begin('all')
    first('refused')
    expect(editorAfter(told.at(-1)!)).toMatchObject({ editing: true, reviewing: true })
    expect(editorAfter(told.at(-1)!).notice).toContain('refused')
    const late = outcomes.begin('all')
    outcomes.begin('all')('saved')
    expect(editorAfter(told.at(-1)!)).toEqual({ editing: false, reviewing: false, notice: null })
    late('unconfirmed')
    expect(told.at(-1)!.result).toBe('saved')
    outcomes.discard()
    expect(editorAfter(told.at(-1)!).editing).toBe(false)
    outcomes.begin('all')('unconfirmed')
    expect(editorAfter(told.at(-1)!).notice).toContain('not confirmed')
  })
})

describe('a bulk action', () => {
  it('counts and words a write that is not confirmed apart from a failure', async () => {
    const run = await runRows(['a', 'b', 'c'], async (key) => {
      if (key === 'b') throw new Unconfirmed('not known')
      if (key === 'c') throw new Error('refused')
    })
    expect(run.failures.map((row) => row.key)).toEqual(['c'])
    expect(run.unconfirmed.map((row) => row.key)).toEqual(['b'])
    expect(bulkSummary('Assign Persona', 1, 1, 1)).toBe(
      'Assign Persona: 1 succeeded, 1 failed, 1 not confirmed and kept selected for review.'
    )
    expect(bulkSummary('Assign Persona', 0, 0, 1)).toBe(
      'Assign Persona: 0 succeeded, 1 not confirmed and kept selected for review.'
    )
    expect(bulkSummary('Activate', 1, 1, 0)).toBe('Activate: 1 succeeded, 1 failed and kept selected for review.')
    expect(bulkSummary('Activate', 2, 0, 0)).toBe('Activate: 2 succeeded.')
  })
})
