import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { loadPack } from '../../src/character/loader.js'
import { forgetBarrier } from '../../src/memory/store.js'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { resolveSettings } from '../../src/settings/settings.js'
import { interruptRunningTurns } from '../../src/storage/recovery.js'
import { openTurn } from '../../src/storage/turns.js'
import { admitPhotoIngress, claimPhotoAttempt, persistPhotoResolution } from '../../src/storage/web-photo.js'
import { registerCoreTools } from '../../src/tools/core/index.js'
import type { ImageCandidate, ToolPorts } from '../../src/tools/ports.js'
import { createToolRegistry } from '../../src/tools/registry.js'
import { PrivateSearchError } from '../../src/tools/search-privacy.js'
import type { PhotoTurnControl } from '../../src/turn/photo-phase.js'
import { scopedPhotoWindow } from '../../src/turn/photo-window.js'
import { createTurnSources } from '../../src/turn/sources.js'
import type { TurnContext } from '../../src/turn/types.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const subject = 'Driver Kestrel'
const now = () => new Date('2026-01-01T00:00:00Z')
const candidates: ImageCandidate[] = [
  {
    url: 'https://assets.example.test/circuit-map.png',
    evidence: [
      { parentTitle: subject, parentUrl: 'https://one.example.test/driver-kestrel', relation: 'main', providerRank: 1 }
    ]
  },
  {
    url: 'https://assets.example.test/a7f192',
    evidence: [
      { parentTitle: subject, parentUrl: 'https://one.example.test/driver-kestrel', relation: 'main', providerRank: 2 }
    ]
  }
]

function fixture(options: { standalone?: boolean; command?: boolean } = {}) {
  const storage = tmpStorage()
  const chat = ensureChat(storage, { waId: 'fixture-chat', type: 'dm' }, now)
  setChatStatus(storage, { chatId: chat.chatId, status: 'active', actor: 'fixture' }, now)
  const binding = { chatId: chat.chatId, senderId: 'fixture-member', mid: 'fixture-mid', routeId: 'fixture-route' }
  const attempt = { ...binding, turnId: 'fixture-turn', fence: 'fixture-fence' }
  admitPhotoIngress(
    storage,
    { ...binding, evidenceHash: 'a'.repeat(64) },
    {
      kind: 'owned',
      origin: options.command ? 'command' : 'natural',
      text: `show ${subject}`,
      deadline: '2026-01-01T00:01:00Z'
    },
    now
  )
  openTurn(
    storage,
    {
      ...attempt,
      kind: options.command ? 'command' : 'reply',
      mids: [binding.mid],
      photoRouteId: binding.routeId,
      also: (db) => {
        expect(claimPhotoAttempt(db, binding, attempt.turnId, attempt.fence, now)).toBe(true)
      }
    },
    now
  )
  const plan = { decision: 'photo', subject, count: 1, source: 'forced' } as const
  const fence = storage.tx((db) => {
    const { fence } = scopedPhotoWindow(
      db,
      attempt,
      `show ${subject}`,
      { historyEnabled: true, maxMessages: 40, windowDays: 1 },
      now()
    )
    expect(persistPhotoResolution(db, attempt, plan, now, fence)).toBe(true)
    return fence
  })
  const mayPrepare = vi.fn(() => true)
  const photo: PhotoTurnControl = {
    attempt,
    fence,
    plan,
    phase: 'prepare',
    slot: 'unused',
    outcome: 'unresolved',
    allowedMimes: ['image/png'],
    offerPersona: false,
    mayPrepare,
    mayNominate: () => true
  }
  const context: TurnContext = {
    turnId: attempt.turnId,
    chat,
    senderId: binding.senderId,
    character: loadPack('characters/example', 'repository'),
    kind: options.command ? 'command' : 'reply',
    ...(options.command ? { commandTool: 'send_photo' } : {}),
    settings: resolveSettings(storage, chat),
    delivery: { kind: 'reply' },
    sources: createTurnSources(),
    deadline: now().getTime() + 60_000,
    nativePhotoMode: true,
    photo
  }
  const search = vi.fn(async (_query: string) => [
    { title: 'fixture fact', snippet: 'fourth', url: 'https://one.example.test/results' }
  ])
  const images = vi.fn(async (_query: string) => candidates)
  const download = vi.fn(async (_url: string) => ({ data: Buffer.from('not image'), contentType: 'image/png' }))
  const permission = vi.fn(() => true)
  const ports: ToolPorts = {
    filesDir: tmpDir(),
    search: { search, images },
    page: { read: async () => ({ title: 'fixture', text: 'fixture' }), download }
  }
  const registry = createToolRegistry({
    storage,
    now,
    config: { tools: { defaultTimeoutMs: 5000 } },
    logger: createLogger({ level: 'error', module: 'photo-phase-test', sink: () => {} }),
    redactor: createRedactor()
  })
  registerCoreTools(registry, ports, {
    feedback: { formUrl: '', referenceEntryId: '', refTtlHours: 168 },
    ...(options.standalone ? { standaloneTextOnly: true, standalonePhotoPermission: permission } : {})
  })
  const invoke = (
    name: string,
    args: unknown,
    callId = 'fixture-call',
    source: 'model' | 'command' | 'policy' = name === 'send_photo' && context.photo?.phase === 'prepare'
      ? 'policy'
      : 'model'
  ) => registry.call(name, args, context, { callId, source })
  const nomination = { subject, count: 1, source: 'forced' }
  function retry() {
    expect(interruptRunningTurns(storage, now)).toContain(context.turnId)
    const next = { ...attempt, turnId: 'retry-turn', fence: 'retry-fence' }
    openTurn(
      storage,
      {
        ...next,
        kind: context.kind === 'command' ? 'command' : 'reply',
        mids: [next.mid],
        photoRouteId: next.routeId,
        also: (db) => {
          expect(claimPhotoAttempt(db, binding, next.turnId, next.fence, now)).toBe(true)
        }
      },
      now
    )
    context.turnId = next.turnId
    context.photo = { ...photo, attempt: next, phase: 'prepare', slot: 'unused', outcome: 'unresolved' }
    return context.photo
  }
  return {
    storage,
    registry,
    context,
    photo,
    mayPrepare,
    search,
    images,
    download,
    permission,
    invoke,
    nomination,
    ports,
    retry
  }
}

function png() {
  return execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=320x480:rate=1',
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      'pipe:1'
    ],
    { maxBuffer: 5_000_000, timeout: 5000 }
  )
}

describe('isolated photo preparation', () => {
  it.each([true, false])('reports local privacy refusal without a download (owned %s)', async (owned) => {
    const { context, invoke, nomination, images, download } = fixture()
    if (!owned) {
      context.photo = undefined
      context.nativePhotoMode = false
    }
    images.mockRejectedValueOnce(new PrivateSearchError())
    expect(await invoke('send_photo', owned ? nomination : { query: 'fixture' })).toMatchObject({
      ok: false,
      kind: 'refused'
    })
    expect(images).toHaveBeenCalledTimes(1)
    expect(download).not.toHaveBeenCalled()
  })

  it('advertises only the preparation photo schema and refuses factual calls, including cached ones', async () => {
    const { registry, context, photo, invoke, search, nomination } = fixture()
    context.photo = undefined
    // Exercise the photo phase restriction independently of the guard after a nonempty search.
    search.mockResolvedValueOnce([])
    expect((await invoke('web_search', { query: 'fixture' }, 'fact')).ok).toBe(true)
    expect((await invoke('set_mute', { muted: false }, 'cached-mutation')).ok).toBe(true)
    context.photo = photo
    const offered = registry.offered(context)
    expect(offered.map((tool) => tool.schema.name)).toEqual(['send_photo'])
    expect(offered[0]!.schema.parameters).toMatchObject({
      additionalProperties: false,
      properties: { subject: { minLength: 1, maxLength: 120 }, count: { minimum: 1, maximum: 3 } },
      required: ['subject']
    })
    expect(offered[0]!.schema.parameters.properties).not.toHaveProperty('query')
    expect(await invoke('web_search', { query: 'fixture' }, 'fact')).toMatchObject({ ok: false, kind: 'refused' })
    expect(await invoke('set_mute', { muted: false }, 'cached-mutation')).toMatchObject({ ok: false, kind: 'refused' })
    expect(registry.rulesText(context)).not.toContain('web_search')
    expect(search).toHaveBeenCalledTimes(1)
    photo.phase = 'facts'
    expect(offered[0]!.available?.()).toBe(false)
    expect(await invoke('send_photo', nomination)).toMatchObject({ ok: false, kind: 'refused' })
  })

  it('freezes the selected subject before searching, reserves one slot and binds only a prepared receipt', async () => {
    const { storage, registry, context, photo, nomination, images, download, invoke } = fixture()
    const data = png()
    images.mockImplementationOnce(async () => {
      expect(storage.read((db) => db.prepare('SELECT subject, depiction FROM web_photo_ingress').get())).toEqual({
        subject,
        depiction: 'photo'
      })
      expect(photo.slot).toBe('used')
      expect(registry.offered(context)).toEqual([])
      expect(await invoke('send_photo', nomination, 'parallel')).toMatchObject({ ok: false, kind: 'refused' })
      return candidates
    })
    download.mockResolvedValueOnce({ data, contentType: 'image/png' })
    const result = await invoke('send_photo', nomination)
    expect(result).toMatchObject({ ok: true, data: { prepared: true }, receipt: { kind: 'photo.found' } })
    expect(result.ok && result.data).not.toHaveProperty('attached')
    expect(images).toHaveBeenCalledExactlyOnceWith(subject, expect.any(AbortSignal))
    expect(download).toHaveBeenCalledExactlyOnceWith(candidates[1]!.url, expect.any(AbortSignal), 5_000_000)
    expect(photo.outcome).toBe('prepared')
    expect(
      storage.read((db) =>
        db.prepare('SELECT preparation_call_id, preparation_receipt_id, file_sha256 FROM web_photo_ingress').get()
      )
    ).toEqual({
      preparation_call_id: 'fixture-call',
      preparation_receipt_id: result.ok && result.receipt?.receiptId,
      file_sha256: result.ok && result.receipt?.target
    })
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM standalone_delivery').pluck().get())).toBe(0)
    expect(await invoke('send_photo', nomination)).toMatchObject({ ok: false, kind: 'refused' })
  })

  it('reuses the exact original receipt after an interrupted attempt, never another search', async () => {
    const { storage, images, download, invoke, nomination, retry } = fixture()
    download.mockResolvedValueOnce({ data: png(), contentType: 'image/png' })
    const first = await invoke('send_photo', nomination)
    expect(first.ok).toBe(true)
    const next = retry()
    const second = await invoke('send_photo', nomination, 'retry-call')
    expect(second).toEqual(first)
    expect(next.outcome).toBe('prepared')
    expect(images).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledTimes(1)
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM receipt').pluck().get())).toBe(1)
    expect(
      storage.read((db) => db.prepare('SELECT preparation_turn_id, preparation_call_id FROM web_photo_ingress').get())
    ).toEqual({ preparation_turn_id: 'fixture-turn', preparation_call_id: 'fixture-call' })
  })

  it('does not search again if the bound file is damaged on retry', async () => {
    const { images, download, invoke, nomination, retry, ports } = fixture()
    download.mockResolvedValueOnce({ data: png(), contentType: 'image/png' })
    const first = await invoke('send_photo', nomination)
    expect(first.ok && first.receipt).toBeTruthy()
    if (!first.ok || !first.receipt) throw new Error('fixture prep failed')
    writeFileSync(join(ports.filesDir, first.receipt.state!.attachment as string), 'different bytes')
    const next = retry()
    expect(await invoke('send_photo', nomination, 'retry-call')).toMatchObject({ ok: false })
    expect(next.outcome).toBe('failed')
    expect(images).toHaveBeenCalledTimes(1)
  })

  it('rolls back receipt and file metadata when the ingress cannot bind the exact preparation', async () => {
    const { storage, download, invoke, nomination, photo } = fixture()
    storage.tx((db) =>
      db.exec(`CREATE TRIGGER fixture_reject_binding BEFORE UPDATE OF preparation_receipt_id ON web_photo_ingress
        BEGIN SELECT RAISE(IGNORE); END`)
    )
    download.mockResolvedValueOnce({ data: png(), contentType: 'image/png' })
    expect(await invoke('send_photo', nomination)).toMatchObject({ ok: false, kind: 'error' })
    expect(photo.outcome).toBe('failed')
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM receipt').pluck().get())).toBe(0)
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM tool_result').pluck().get())).toBe(0)
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM file').pluck().get())).toBe(0)
  })

  it('does not borrow a cached result or start discovery under a reused call id', async () => {
    const { storage, context, photo, invoke, nomination, images } = fixture()
    context.photo = undefined
    expect((await invoke('set_mute', { muted: false }, 'used-id')).ok).toBe(true)
    context.photo = photo
    expect(await invoke('send_photo', nomination, 'used-id')).toMatchObject({ ok: false, kind: 'refused' })
    expect(images).not.toHaveBeenCalled()
    expect(storage.read((db) => db.prepare('SELECT subject FROM web_photo_ingress').pluck().get())).toBe(subject)
  })

  it('denies native unowned calls and removes the photo command from the catalog', async () => {
    const { registry, context, invoke, nomination, images, download } = fixture()
    download.mockResolvedValueOnce({ data: png(), contentType: 'image/png' })
    expect((await invoke('send_photo', nomination)).ok).toBe(true)
    context.photo = undefined
    expect(registry.enabled('send_photo', context)).toBe(true)
    expect(registry.commands(context)).not.toContainEqual(expect.objectContaining({ name: 'photo' }))
    expect(registry.offered(context).map((tool) => tool.schema.name)).not.toContain('send_photo')
    const listed = await invoke('list', {}, 'list-call', 'command')
    expect(listed.ok).toBe(true)
    // /list speaks in plain words: never a tool id.
    expect(JSON.stringify(listed)).not.toContain('send_photo')
    expect(await invoke('send_photo', { query: subject })).toMatchObject({ ok: false, kind: 'refused' })
    context.nativePhotoMode = false
    // A native preparation receipt must never appear as a legacy attachment replay.
    expect(await invoke('send_photo', { query: subject })).toMatchObject({ ok: false, kind: 'refused' })
    download.mockResolvedValueOnce({ data: Buffer.from('legacy fixture'), contentType: 'image/png' })
    expect(await invoke('send_photo', { query: subject }, 'legacy-call')).toMatchObject({
      ok: true,
      data: { attached: true }
    })
    expect(images).toHaveBeenCalledTimes(2)
  })

  it.each([
    { query: 'other subject' },
    { subject: 'Driver Falcon', count: 1, source: 'forced' },
    { subject, count: 1, source: 'forced', recipient: 'other' },
    { subject, count: 2, source: 'forced' },
    { subject, count: 1, source: 'persona' }
  ])('rejects a mismatched preparation nomination without searching: %j', async (args) => {
    const { invoke, images, photo, nomination } = fixture()
    expect(await invoke('send_photo', args)).toMatchObject({ ok: false })
    expect(photo.outcome).toBe('disabled')
    expect(await invoke('send_photo', nomination, 'second-call')).toMatchObject({ ok: false, kind: 'refused' })
    expect(images).not.toHaveBeenCalled()
  })

  it('defers one accepted persona call and refuses a call after a page read', async () => {
    const { context, photo, invoke, images } = fixture()
    photo.phase = 'facts'
    photo.offerPersona = true
    context.sources.markRead()
    expect(await invoke('send_photo', { subject }, 'tainted')).toMatchObject({ ok: false, code: 'after_read' })
    context.sources = createTurnSources()
    expect(await invoke('send_photo', { subject }, 'persona')).toMatchObject({
      ok: true,
      data: 'You will show a photo of Driver Kestrel with your reply. Do not describe it.'
    })
    expect(photo.persona).toMatchObject({ subject, count: 1, callId: 'persona' })
    expect(await invoke('send_photo', { subject }, 'duplicate')).toMatchObject({ ok: false })
    expect(images).not.toHaveBeenCalled()
  })

  it('waits for a pending page read and refuses a state change for a policy-owned photo', async () => {
    const { context, photo, invoke, images, nomination } = fixture()
    let finishRead!: () => void
    context.sources.track(
      new Promise<void>((resolve) => {
        finishRead = resolve
      })
    )
    const call = invoke('send_photo', nomination, 'policy-call', 'policy')
    expect(photo.slot).toBe('used')
    context.sources.markRead()
    finishRead()
    expect(await call).toMatchObject({ ok: false, kind: 'refused', code: 'after_read' })
    expect(images).not.toHaveBeenCalled()
  })

  it.each(['policy', 'forget', 'phase', 'permission'] as const)(
    'rolls back a late preparation when %s changes during discovery',
    async (revoke) => {
      const { storage, context, photo, mayPrepare, permission, invoke, download, nomination } = fixture({
        standalone: true
      })
      const data = png()
      download.mockImplementationOnce(async () => {
        if (revoke === 'policy') mayPrepare.mockReturnValue(false)
        if (revoke === 'forget') storage.tx((db) => forgetBarrier(db, context.chat.chatId, now))
        if (revoke === 'phase') photo.phase = 'facts'
        if (revoke === 'permission') permission.mockReturnValue(false)
        return { data, contentType: 'image/png' }
      })
      expect(await invoke('send_photo', nomination)).toMatchObject({ ok: false })
      expect(storage.read((db) => db.prepare('SELECT count(*) FROM receipt').pluck().get())).toBe(0)
      expect(storage.read((db) => db.prepare('SELECT count(*) FROM tool_result').pluck().get())).toBe(0)
      expect(storage.read((db) => db.prepare('SELECT count(*) FROM file').pluck().get())).toBe(0)
      expect(
        storage.read((db) => db.prepare('SELECT preparation_receipt_id FROM web_photo_ingress').pluck().get())
      ).toBeNull()
    }
  )

  it('checks live standalone permission independently of the feature and rejects a cached offer', async () => {
    const { registry, context, permission, photo, nomination, images } = fixture({ standalone: true })
    const offer = registry.offered(context)[0]!
    expect(offer.schema.name).toBe('send_photo')
    permission.mockReturnValue(false)
    expect(offer.available?.()).toBe(false)
    expect(registry.commands(context)).not.toContainEqual(expect.objectContaining({ name: 'photo' }))
    expect(await offer.call(nomination, 'cached-model-offer', new AbortController().signal)).toMatchObject({
      ok: false
    })
    expect(await offer.policyCall!(nomination, 'cached-offer', new AbortController().signal)).toMatchObject({
      ok: false
    })
    expect(photo.outcome).toBe('disabled')
    expect(images).not.toHaveBeenCalled()
  })

  it('records actual policy preparation and refuses retired command authority', async () => {
    const actual = fixture()
    actual.download.mockResolvedValueOnce({ data: png(), contentType: 'image/png' })
    expect(
      (
        await actual.registry.offered(actual.context)[0]!.policyCall!(
          actual.nomination,
          'actual-policy',
          new AbortController().signal
        )
      ).ok
    ).toBe(true)
    expect(actual.storage.read((db) => db.prepare('SELECT source FROM tool_call').pluck().get())).toBe('policy')
    const retired = fixture({ command: true })
    expect(await retired.invoke('send_photo', retired.nomination, 'retired-command', 'command')).toMatchObject({
      ok: false,
      kind: 'refused'
    })
    expect(retired.images).not.toHaveBeenCalled()
    const mismatched = fixture()
    expect(
      await mismatched.invoke(
        'send_photo',
        { ...mismatched.nomination, subject: 'Driver Falcon' },
        'wrong-policy',
        'policy'
      )
    ).toMatchObject({ ok: false })
    expect(mismatched.images).not.toHaveBeenCalled()
  })

  it('does not replace a persisted subject with another nomination', async () => {
    const { storage, photo, invoke, images, nomination } = fixture()
    storage.tx((db) => {
      expect(
        persistPhotoResolution(
          db,
          photo.attempt,
          { ...nomination, decision: 'photo', source: 'forced', count: 1, subject: 'Driver Falcon' },
          now,
          photo.fence
        )
      ).toBe(false)
    })
    expect(await invoke('send_photo', { ...nomination, subject: 'Driver Falcon' })).toMatchObject({ ok: false })
    expect(images).not.toHaveBeenCalled()
    expect(storage.read((db) => db.prepare('SELECT subject FROM web_photo_ingress').pluck().get())).toBe(subject)
  })

  it('refuses a cached external tool during preparation and restores factual access afterward', async () => {
    const { registry, context, photo, invoke } = fixture()
    const external = vi.fn(async () => 'fixture fact')
    context.settings['mcp.fixture'] = { value: true, level: 'chat' }
    registry.registerExternal({
      name: 'fixture.lookup',
      description: 'Fixture lookup',
      parameters: { type: 'object' },
      feature: 'mcp.fixture',
      chats: [context.chat.chatId],
      timeoutMs: 1000,
      invoke: external
    })
    context.photo = undefined
    const oldOffer = registry.offered(context).find((tool) => tool.schema.name === 'fixture__lookup')!
    context.photo = photo
    expect(oldOffer.available?.()).toBe(false)
    expect(await invoke('fixture.lookup', {})).toMatchObject({ ok: false, kind: 'refused' })
    expect(external).not.toHaveBeenCalled()
    photo.phase = 'facts'
    expect(oldOffer.available?.()).toBe(true)
    expect(await invoke('fixture.lookup', {}, 'facts-call')).toMatchObject({ ok: true })
    expect(external).toHaveBeenCalledTimes(1)
  })

  it('keeps search and photos independently switched and rejects unvalidated image bytes', async () => {
    const { storage, context, photo, invoke, nomination, images, registry } = fixture()
    context.settings['features.search'] = { value: false, level: 'chat' }
    expect(registry.offered(context).map((tool) => tool.schema.name)).toEqual(['send_photo'])
    expect(await invoke('send_photo', nomination)).toMatchObject({ ok: false, kind: 'unavailable' })
    expect(photo.outcome).toBe('failed')
    expect(images).toHaveBeenCalledTimes(1)
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM receipt').pluck().get())).toBe(0)
    photo.phase = 'facts'
    context.settings['features.photos'] = { value: false, level: 'chat' }
    expect(registry.commands(context)).not.toContainEqual(expect.objectContaining({ name: 'photo' }))
  })
})
