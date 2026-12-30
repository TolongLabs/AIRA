import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createGatewayServer } from '../../src/gateway/server.js'
import { createStandaloneGateway } from '../../src/gateway/standalone.js'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import type { TurnService } from '../../src/turn/pipeline.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const now = () => new Date('2026-01-01T00:00:00Z')
const profile = 'fixture'
const adapterVersion = 'hermes-v0.23.4'
const helperSha256 = createHash('sha256').update('synthetic helper fixture').digest('hex')
const verified = [{ adapterVersion, helperSha256 }] as const
const capabilities = ['text', 'document', 'receive-image', 'receive-audio', 'receive-video', 'receive-pdf', 'scheduler']
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function fixture(installationMode: 'standalone' | 'legacy' = 'standalone') {
  const root = tmpDir()
  const storage = tmpStorage()
  const adapter = createStandaloneGateway(root, storage, now, verified)
  const authorization = 'Bearer ' + readFileSync(join(root, 'standalone', 'gateway.token'), 'utf8').trim()
  const base = { schemaVersion: 2, adapterVersion, profile, deadlineMs: now().getTime() + 5000 }
  const parent = adapter.attachTyped({ ...base, action: 'connect', capabilities })
  if (parent.state !== 'connected' || parent.protocolVersion !== 2) throw new Error('fixture route unavailable')
  const attachment = {
    ...base,
    schemaVersion: 3,
    parentRouteId: parent.routeId,
    helperSha256,
    action: 'connect',
    mimes: ['image/jpeg', 'image/png']
  }
  let ready = true
  const server = createGatewayServer({
    installationMode,
    standaloneGateway: adapter,
    turns: {} as TurnService,
    storage,
    logger: createLogger({ level: 'error', module: 'test', sink: () => undefined }),
    redactor: createRedactor(),
    ready: () => ready,
    chatbotReady: () => false
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  async function post(body: unknown, path = '/v3/aira/attach-photo', credential = authorization) {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: 'POST',
      headers: { authorization: credential, 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    })
    return { status: response.status, body: await response.json() }
  }
  return {
    adapter,
    root,
    storage,
    authorization,
    base,
    parent,
    attachment,
    post,
    stopStartup: () => {
      ready = false
    }
  }
}

describe('standalone photo capability', () => {
  it('negotiates a fresh photo route without changing the verified v2 status or receipt', async () => {
    const core = await fixture()
    const receiptPath = join(core.root, 'standalone', 'hermes.json')
    const receipt = readFileSync(receiptPath, 'utf8')
    expect(JSON.parse(receipt)).toEqual({
      schemaVersion: 2,
      state: 'connected',
      adapterVersion,
      profile,
      verifiedAt: now().toISOString(),
      routeId: core.parent.routeId,
      capabilities
    })
    expect(core.adapter.photoStatus()).toBeNull()
    expect((await core.post(core.attachment, undefined, 'Bearer ' + '0'.repeat(64))).status).toBe(401)
    expect((await core.post(core.attachment)).status).toBe(200)
    const status = core.adapter.photoStatus()!
    expect(status).toEqual({ routeId: expect.any(String), profile, mimes: ['image/jpeg', 'image/png'] })
    expect(status.routeId).not.toBe(core.parent.routeId)
    expect(core.adapter.status()).toEqual(core.parent)
    expect(readFileSync(receiptPath, 'utf8')).toBe(receipt)
    expect(core.adapter.authorizedPhotoRoute(core.authorization, status.routeId, profile)).toBe(true)
    expect(core.adapter.authorizedPhotoRoute(core.authorization, core.parent.routeId, profile)).toBe(false)
    expect(core.adapter.authorizedPhotoRoute(core.authorization, status.routeId, 'different')).toBe(false)
    expect(core.adapter.authorizedPhotoRoute('Bearer ' + '0'.repeat(64), status.routeId, profile)).toBe(false)
    expect(core.adapter.reminderScopeFor(status.routeId, 'missing')).toBeNull()
    expect(() =>
      core.adapter.parseTypedTurn({
        schemaVersion: 2,
        routeId: status.routeId,
        profile,
        platform: 'whatsapp',
        kind: 'dm',
        chat: 'fixture-chat',
        sender: 'fixture-member',
        mid: 'fixture-mid',
        text: 'fixture text'
      })
    ).toThrow()
    const next = await core.post(core.attachment)
    expect(next).toEqual({ status: 200, body: { schemaVersion: 3, photo: core.adapter.photoStatus() } })
    expect(core.adapter.photoStatus()!.routeId).toBe(status.routeId)
    expect(core.adapter.authorizedPhotoRoute(core.authorization, status.routeId, profile)).toBe(true)
  })

  it('rejects malformed or unapproved attachments without changing either route', async () => {
    const core = await fixture()
    expect((await core.post(core.attachment)).status).toBe(200)
    const current = core.adapter.photoStatus()
    const receipt = join(core.root, 'standalone', 'hermes-photo.json')
    expect(statSync(receipt).mode & 0o777).toBe(0o600)
    for (const malformed of [
      { ...core.attachment, schemaVersion: 2 },
      { ...core.attachment, adapterVersion: 'unknown-version' },
      { ...core.attachment, helperSha256: 'short' },
      { ...core.attachment, routeId: randomUUID() },
      { ...core.attachment, mimes: ['image/png', 'image/jpeg'] },
      { ...core.attachment, mimes: ['image/jpeg'] },
      { ...core.attachment, mimes: ['image/jpeg', 'image/jpeg'] },
      { ...core.attachment, mimes: ['image/jpeg', 'image/png', 'image/webp'] },
      { ...core.attachment, capabilities: ['text'] },
      JSON.stringify(core.attachment).replace('{', '{"profile":"different",'),
      JSON.stringify(core.attachment).replace('{', '{"pr\\u006ffile":"different",')
    ]) {
      expect((await core.post(malformed)).status).toBe(400)
      expect(core.adapter.photoStatus()).toEqual(current)
    }
    for (const stale of [
      { ...core.attachment, parentRouteId: randomUUID() },
      { ...core.attachment, profile: 'different' },
      { ...core.attachment, adapterVersion: 'hermes-v0.23.3' },
      { ...core.attachment, helperSha256: 'a'.repeat(64) },
      { ...core.attachment, deadlineMs: now().getTime() },
      { ...core.attachment, deadlineMs: now().getTime() + 10_001 }
    ]) {
      expect((await core.post(stale)).status).toBe(409)
      expect(core.adapter.photoStatus()).toEqual(current)
    }
    // A claim of a helper hash does not constitute installed release evidence.
    const unverified = createStandaloneGateway(core.root, core.storage, now)
    expect(unverified.photoStatus()).toBeNull()
    expect(() => unverified.attachPhoto(core.attachment)).toThrow('hermes_contract_failed')
    expect(core.adapter.status()).toEqual(core.parent)
  })

  it('checks active chat policy on the separate photo route and keeps report permission independent', async () => {
    const core = await fixture()
    expect((await core.post(core.attachment)).status).toBe(200)
    const { routeId } = core.adapter.photoStatus()!
    const chat = ensureChat(core.storage, { waId: 'fixture-chat', type: 'dm' })
    const { chatId } = chat
    const photo = () => core.adapter.canDeliverPhoto(routeId, chatId)
    const report = () => core.adapter.canDeliverPhotoReport(routeId, chatId)
    expect(photo()).toBe(false)
    expect(report()).toBe(false)
    setChatStatus(core.storage, { chatId, status: 'active', actor: 'fixture' })
    expect(photo()).toBe(true)
    expect(report()).toBe(true)
    expect(core.adapter.canDeliverPhoto(core.parent.routeId, chatId)).toBe(false)
    expect(core.adapter.canDeliverPhotoReport(core.parent.routeId, chatId)).toBe(false)
    expect(core.adapter.canDeliverDocument(routeId, chatId)).toBe(false)
    expect(core.adapter.canDeliverDocument(core.parent.routeId, chatId)).toBe(true)
    expect(core.adapter.canReceiveMedia(routeId, chatId)).toBe(false)
    expect(core.adapter.canReceiveMedia(core.parent.routeId, chatId)).toBe(true)
    expect(core.adapter.reminderScopeFor(routeId, chatId)).toBeNull()
    expect(core.adapter.reminderScopeFor(core.parent.routeId, chatId)).toEqual({
      routeId: core.parent.routeId,
      profile
    })
    const set = (key: 'features.photos' | 'features.reports' | 'features.media', value: boolean) =>
      setSetting(core.storage, { level: 'chat', scope: chatId, key, value, actor: 'fixture' })
    set('features.photos', false)
    expect(photo()).toBe(false)
    expect(report()).toBe(true)
    set('features.photos', true)
    set('features.media', false)
    set('features.reports', false)
    expect(photo()).toBe(true)
    expect(report()).toBe(false)
    set('features.reports', true)
    setSetting(core.storage, {
      level: 'chat',
      scope: chatId,
      key: 'muted',
      value: { by: 'fixture', at: now().toISOString() },
      actor: 'fixture'
    })
    // Requested replies preserve the existing mayDeliver reply policy even when muted.
    expect(photo()).toBe(true)
    expect(report()).toBe(true)
    expect(core.adapter.photoStatus()?.routeId).toBe(routeId)
  })

  it('revokes photo authority independently and whenever its v2 parent is replaced or downgraded', async () => {
    const core = await fixture()
    expect((await core.post(core.attachment)).status).toBe(200)
    const photo = core.adapter.photoStatus()!
    const reopened = createStandaloneGateway(core.root, core.storage, now, verified)
    expect(reopened.photoStatus()).toEqual(photo)
    const identical = await core.post({ ...core.base, action: 'connect', capabilities }, '/v2/aira/attach-check')
    expect(identical).toEqual({ status: 200, body: { schemaVersion: 2, hermes: core.parent } })
    expect(reopened.photoStatus()).toEqual(photo)
    const disconnect = {
      ...core.base,
      schemaVersion: 3,
      action: 'disconnect',
      parentRouteId: core.parent.routeId,
      routeId: photo.routeId,
      helperSha256
    }
    expect((await core.post({ ...disconnect, routeId: core.parent.routeId })).status).toBe(409)
    expect((await core.post(disconnect)).body).toEqual({ schemaVersion: 3, photo: null })
    expect(reopened.photoStatus()).toBeNull()
    expect(reopened.status()).toEqual(core.parent)
    expect((await core.post(core.attachment)).status).toBe(200)
    const next = core.adapter.photoStatus()!
    expect(next.routeId).not.toBe(photo.routeId)
    expect((await core.post(disconnect)).status).toBe(409)
    const textOnly = core.adapter.attachTyped({ ...core.base, action: 'connect', capabilities: ['text'] })
    if (textOnly.state !== 'connected' || textOnly.protocolVersion !== 2) throw new Error('fixture route unavailable')
    expect(reopened.photoStatus()).toBeNull()
    expect((await core.post(core.attachment)).status).toBe(409)
    expect(reopened.authorizedPhotoRoute(core.authorization, next.routeId, profile)).toBe(false)
    expect((await core.post({ ...core.attachment, parentRouteId: textOnly.routeId })).status).toBe(200)
    const chat = ensureChat(core.storage, { waId: 'fixture-chat', type: 'dm' })
    setChatStatus(core.storage, { chatId: chat.chatId, status: 'active', actor: 'fixture' })
    const latest = reopened.photoStatus()!
    expect(reopened.canDeliverPhoto(latest.routeId, chat.chatId)).toBe(true)
    expect(reopened.canDeliverPhotoReport(latest.routeId, chat.chatId)).toBe(false)
    const downgrade = await core.post(
      { ...core.base, action: 'downgrade', routeId: textOnly.routeId },
      '/v2/aira/attach-check'
    )
    expect(downgrade).toEqual({
      status: 200,
      body: {
        schemaVersion: 2,
        hermes: {
          state: 'connected',
          adapterVersion,
          profile,
          verifiedAt: now().toISOString()
        }
      }
    })
    expect(reopened.photoStatus()).toBeNull()
    expect((await core.post({ ...core.attachment, parentRouteId: textOnly.routeId })).status).toBe(409)
    const v1 = { schemaVersion: 1, adapterVersion, profile, action: 'connect' }
    expect(await core.post(v1, '/v1/aira/attach-check')).toEqual({
      status: 200,
      body: {
        schemaVersion: 1,
        hermes: { state: 'connected', adapterVersion, profile, verifiedAt: now().toISOString() }
      }
    })
    expect((await core.post({ ...v1, mimes: ['image/jpeg', 'image/png'] }, '/v1/aira/attach-check')).status).toBe(400)
    expect(
      (await core.post({ ...core.base, action: 'connect', capabilities: ['text', 'image'] }, '/v2/aira/attach-check'))
        .status
    ).toBe(400)
    expect(reopened.photoStatus()).toBeNull()
    const restored = reopened.attachTyped({ ...core.base, action: 'connect', capabilities })
    expect(restored.routeId).not.toBe(core.parent.routeId)
    expect(reopened.photoStatus()).toBeNull()
    expect((await core.post({ ...core.attachment, parentRouteId: restored.routeId })).status).toBe(200)
    expect(
      (await core.post({ ...core.base, action: 'disconnect', routeId: restored.routeId }, '/v2/aira/attach-check'))
        .status
    ).toBe(200)
    expect(reopened.photoStatus()).toBeNull()
  })

  it('fails closed on unreadable private photo state without disabling the v2 parent', async () => {
    const core = await fixture()
    expect((await core.post(core.attachment)).status).toBe(200)
    const route = core.adapter.photoStatus()!
    chmodSync(join(core.root, 'standalone', 'hermes-photo.json'), 0o644)
    expect(core.adapter.photoStatus()).toBeNull()
    expect(core.adapter.authorizedPhotoRoute(core.authorization, route.routeId, profile)).toBe(false)
    expect((await core.post(core.attachment)).status).toBe(503)
    expect(core.adapter.status()).toEqual(core.parent)
  })

  it('requires a new route and cutoff when a backed-up receipt has no live lineage marker', async () => {
    const core = await fixture()
    expect((await core.post(core.attachment)).status).toBe(200)
    const old = core.adapter.photoStatus()!
    expect(core.adapter.photoCutoff(old.routeId)).toBe(now().getTime())
    unlinkSync(join(core.root, 'web-photo-activation.json'))
    expect(core.adapter.photoStatus()).toBeNull()
    expect(core.adapter.authorizedPhotoRoute(core.authorization, old.routeId, profile)).toBe(false)
    expect((await core.post(core.attachment)).status).toBe(200)
    const next = core.adapter.photoStatus()!
    expect(next.routeId).not.toBe(old.routeId)
    expect(core.adapter.photoCutoff(next.routeId)).toBe(now().getTime())
    expect(core.adapter.status()).toEqual(core.parent)
  })

  it('never revives a revoked photo route from a restored receipt', async () => {
    const core = await fixture()
    expect((await core.post(core.attachment)).status).toBe(200)
    const route = core.adapter.photoStatus()!
    const path = join(core.root, 'standalone', 'hermes-photo.json')
    const saved = readFileSync(path, 'utf8')
    const { mimes: _mimes, ...attachment } = core.attachment
    expect((await core.post({ ...attachment, action: 'disconnect', routeId: route.routeId })).status).toBe(200)
    writeFileSync(path, saved, { mode: 0o600 })
    expect(core.adapter.photoStatus()).toBeNull()
    expect(core.adapter.authorizedPhotoRoute(core.authorization, route.routeId, profile)).toBe(false)
  })

  it('exposes attachment only on a ready standalone server, not a legacy server', async () => {
    const standalone = await fixture()
    standalone.stopStartup()
    expect((await standalone.post(standalone.attachment)).status).toBe(503)
    expect(standalone.adapter.photoStatus()).toBeNull()
    const legacy = await fixture('legacy')
    expect((await legacy.post(legacy.attachment)).status).toBe(404)
    expect(legacy.adapter.photoStatus()).toBeNull()
  })
})
