import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { forgetBarrier } from '../../src/memory/store.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { openTurn } from '../../src/storage/turns.js'
import {
  admitPhotoIngress,
  claimPhotoAttempt,
  persistPhotoResolution,
  readPhotoRequest
} from '../../src/storage/web-photo.js'
import { prunePhotoEvidence } from '../../src/storage/web-photo-retention.js'
import { photoResolutionPlanSchema as currentPhotoPlanSchema } from '../../src/turn/photo-resolution-types.js'
import { scopedPhotoWindow } from '../../src/turn/photo-window.js'
import { tmpStorage } from '../support/tmp.js'

const start = Date.parse('2026-01-01T00:00:00.000Z')
const clock =
  (ms = 0) =>
  () =>
    new Date(start + ms)
const PHOTO_DEPICTIONS = ['photo', 'portrait', 'full-body', 'aerial'] as const
const MAX_SPAN = 240
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const sourceId = z.string().regex(/^s(?:[1-9]|1[0-2])$/u)
const quote = z.string().min(1).max(MAX_SPAN)
const recordSchema = z.strictObject({
  sourceId,
  host: z.string().min(3).max(253),
  documentDigest: digest,
  field: z.enum(['title', 'snippet']),
  range: z.strictObject({ start: z.int().min(0).max(2048), end: z.int().positive().max(2048) }),
  verbatim: quote,
  digest
})

/** Only bounded, verified attribution sentences survive. Coordinates are Unicode code points within the search field. */
const factualPhotoEvidenceSchema = z.strictObject({
  kind: z.literal('public_identification'),
  subject: z.string().min(2).max(80),
  descriptorDigest: digest,
  sources: z.array(recordSchema).min(2).max(3)
})
const photoContinuationSchema = z.strictObject({
  originMid: z.string().min(1).max(256),
  kind: z.enum(['clarification', 'unavailable'])
})
/** Durable source coordinate. Source IDs on a resolver prompt are attempt-local, not replay authority. */
const resolvedPhotoSpanSchema = z.strictObject({
  position: z.int().nonnegative(),
  kind: z.enum(['current', 'quote', 'prior']),
  role: z.enum(['user', 'assistant']),
  verbatim: z.string().min(1).max(512),
  range: z.strictObject({ start: z.int().nonnegative(), end: z.int().positive() }),
  passageHash: z.string().regex(/^[a-f0-9]{64}$/u)
})
const photoResolutionPlanSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('facts_only') }),
  z.strictObject({
    decision: z.literal('clarify'),
    reason: z.enum(['competing_referents', 'missing_subject', 'role_mismatch', 'uncertain_consent', 'resolver_failed'])
  }),
  z.strictObject({
    decision: z.literal('photo'),
    primary: resolvedPhotoSpanSchema,
    qualifier: resolvedPhotoSpanSchema.optional(),
    intent: resolvedPhotoSpanSchema.nullable(),
    depiction: z.enum(PHOTO_DEPICTIONS),
    requestedCount: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    countEvidence: resolvedPhotoSpanSchema.optional(),
    replyMode: z.enum(['photo_only', 'mixed']),
    stripRequest: resolvedPhotoSpanSchema.optional(),
    continuation: photoContinuationSchema.optional(),
    selectedSubject: z
      .strictObject({
        topicPosition: z.int().positive(),
        answerPosition: z.int().positive(),
        originPlanHash: z.string().regex(/^[a-f0-9]{64}$/u),
        excludeImageSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional()
      })
      .optional(),
    retryQuote: z
      .strictObject({
        position: z.int().positive(),
        passageHash: z.string().regex(/^[a-f0-9]{64}$/u),
        originPlanHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional()
      })
      .optional(),
    identified: z
      .strictObject({
        evidence: factualPhotoEvidenceSchema,
        originIntent: resolvedPhotoSpanSchema,
        exclusion: resolvedPhotoSpanSchema.optional()
      })
      .optional()
  })
])
function fixture() {
  const storage = tmpStorage()
  const { chatId } = ensureChat(storage, { waId: 'fixture@lid', type: 'dm' }, clock())
  setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' })
  const binding = { chatId, senderId: 'fixture-member', routeId: 'fixture-route', mid: 'next' }
  function attempt(mid: string, at = 0, senderId = binding.senderId, routeId = binding.routeId) {
    const input = { ...binding, mid, senderId, routeId, evidenceHash: 'b'.repeat(64) }
    const result = { ...input, turnId: 'turn-' + mid, fence: 'fence-' + mid }
    expect(
      admitPhotoIngress(
        storage,
        input,
        {
          kind: 'owned',
          origin: 'natural',
          deadline: clock(at + 45_000)().toISOString(),
          text: 'fixture request',
          intent: 'ambiguous'
        },
        clock(at)
      )
    ).toEqual({ kind: 'owned', fresh: true })
    openTurn(
      storage,
      {
        chatId,
        senderId,
        turnId: result.turnId,
        mids: [mid],
        kind: 'reply',
        photoRouteId: routeId,
        also: (db) => expect(claimPhotoAttempt(db, input, result.turnId, result.fence, clock(at))).toBe(true)
      },
      clock(at)
    )
    return result
  }
  return { storage, binding, attempt }
}

const photo = { decision: 'photo', subject: 'Fixture subject', count: 2, source: 'forced' } as const
const none = { decision: 'none', source: 'forced' } as const

describe('stored photo decisions', () => {
  it('refuses a photo without a fence and retires a persisted plan missing its fence', () => {
    const { storage, attempt } = fixture()
    const current = attempt('unfenced')
    storage.tx((db) => {
      expect(persistPhotoResolution(db, current, photo, clock())).toBe(false)
      db.prepare(
        `UPDATE web_photo_ingress SET resolution_state='authorized', resolution_source='model',
        subject=?, depiction='photo', requested_count=?, resolution_plan=? WHERE inbound_mid=?`
      ).run(photo.subject, photo.count, JSON.stringify(photo), current.mid)
      expect(readPhotoRequest(db, current)).toMatchObject({ retiredPlan: true, resolutionPlan: null })
    })
  })

  it('refuses to replace a forced none with a persona plan', () => {
    const { storage, attempt } = fixture()
    const current = attempt('no-overwrite')
    storage.tx((db) => {
      expect(persistPhotoResolution(db, current, none, clock())).toBe(true)
      const fence = { chatId: current.chatId, requestId: current.mid, cutoff: 1, forgetEpoch: 0, historyEnabled: true }
      expect(persistPhotoResolution(db, current, { ...photo, source: 'persona' }, clock(), fence)).toBe(false)
      expect(readPhotoRequest(db, current)?.resolutionPlan).toEqual(none)
    })
  })

  it.each([photo, none, { ...photo, source: 'persona' } as const])('stores a strict model plan: %j', (plan) => {
    const { storage, attempt } = fixture()
    const current = attempt('decision')
    storage.tx((db) => {
      const { fence } = scopedPhotoWindow(
        db,
        current,
        'fixture request',
        { historyEnabled: true, maxMessages: 40, windowDays: 1 },
        clock()()
      )
      expect(persistPhotoResolution(db, current, plan, clock(), fence)).toBe(true)
      expect(persistPhotoResolution(db, current, photo, clock())).toBe(false)
      expect(readPhotoRequest(db, current)).toMatchObject({ retiredPlan: false, resolutionPlan: plan })
      expect(
        db.prepare('SELECT resolution_source, resolution_state, requested_count, subject FROM web_photo_ingress').get()
      ).toEqual({
        resolution_source: 'model',
        resolution_state: plan.decision === 'photo' ? 'authorized' : 'facts_only',
        requested_count: plan.decision === 'photo' ? plan.count : null,
        subject: plan.decision === 'photo' ? plan.subject : null
      })
      expect(photoResolutionPlanSchema.safeParse(plan).success).toBe(false)
      expect(currentPhotoPlanSchema.safeParse({ ...plan, extra: true }).success).toBe(false)
    })
  })

  it('reads an old span plan as terminal', () => {
    const { storage, attempt } = fixture()
    const current = attempt('legacy')
    const primary = {
      position: 1,
      kind: 'current',
      role: 'user',
      verbatim: 'fixture',
      range: { start: 0, end: 7 },
      passageHash: 'a'.repeat(64)
    }
    const old = {
      decision: 'photo',
      primary,
      intent: primary,
      depiction: 'photo',
      requestedCount: 1,
      replyMode: 'mixed'
    }
    expect(photoResolutionPlanSchema.safeParse(old).success).toBe(true)
    storage.tx((db) => {
      db.prepare(
        `UPDATE web_photo_ingress SET resolution_state='authorized', resolution_source='model',
        requested_count=1, resolution_plan=?`
      ).run(JSON.stringify(old))
      expect(readPhotoRequest(db, current)).toMatchObject({ retiredPlan: true, resolutionPlan: null })
      expect(persistPhotoResolution(db, current, photo, clock())).toBe(false)
    })
  })

  it('refuses wrong binding, fence, epoch, deadline and cancellation', () => {
    const { storage, attempt } = fixture()
    const current = attempt('fenced')
    storage.tx((db) => {
      const { fence } = scopedPhotoWindow(
        db,
        current,
        'fixture request',
        { historyEnabled: true, maxMessages: 40, windowDays: 1 },
        clock()()
      )
      for (const change of [{ fence: 'wrong' }, { senderId: 'wrong' }, { routeId: 'wrong' }, { chatId: 'wrong' }])
        expect(persistPhotoResolution(db, { ...current, ...change }, photo, clock(), fence)).toBe(false)
      expect(persistPhotoResolution(db, current, photo, clock(45_000), fence)).toBe(false)
      db.prepare('UPDATE web_photo_ingress SET cancelled_at=?').run(clock()().toISOString())
      expect(persistPhotoResolution(db, current, photo, clock(), fence)).toBe(false)
      db.prepare('UPDATE web_photo_ingress SET cancelled_at=NULL').run()
      forgetBarrier(db, current.chatId, clock())
      expect(persistPhotoResolution(db, current, photo, clock(), fence)).toBe(false)
    })
  })

  it('scrubs the private plan on forget and window expiry while keeping the dedup row', () => {
    const { storage, attempt } = fixture()
    const forgotten = attempt('forgotten')
    storage.tx((db) => {
      const { fence } = scopedPhotoWindow(
        db,
        forgotten,
        'fixture request',
        { historyEnabled: true, maxMessages: 40, windowDays: 1 },
        clock()()
      )
      expect(persistPhotoResolution(db, forgotten, photo, clock(), fence)).toBe(true)
      forgetBarrier(db, forgotten.chatId, clock())
      expect(
        db.prepare('SELECT resolution_plan, subject FROM web_photo_ingress WHERE inbound_mid=?').get(forgotten.mid)
      ).toEqual({ resolution_plan: null, subject: null })
    })
    const expired = attempt('expired')
    storage.tx((db) => {
      const { fence } = scopedPhotoWindow(
        db,
        expired,
        'fixture request',
        { historyEnabled: true, maxMessages: 40, windowDays: 1 },
        clock()()
      )
      expect(persistPhotoResolution(db, expired, photo, clock(), fence)).toBe(true)
      prunePhotoEvidence(db, clock(1)().toISOString(), clock(1)().toISOString(), clock()().toISOString())
      expect(
        db.prepare('SELECT resolution_plan, subject FROM web_photo_ingress WHERE inbound_mid=?').get(expired.mid)
      ).toEqual({ resolution_plan: null, subject: null })
    })
  })
})
