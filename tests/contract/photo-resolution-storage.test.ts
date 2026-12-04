import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { forgetBarrier } from '../../src/memory/store.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { closeTurn, openTurn } from '../../src/storage/turns.js'
import {
  admitPhotoIngress,
  claimPhotoAttempt,
  clearPhotoContinuation,
  freezePhotoSubject,
  hasPhotoAuthority,
  persistPhotoResolution,
  readPhotoContinuation,
  readPhotoRequest
} from '../../src/storage/web-photo.js'
import { prunePhotoEvidence } from '../../src/storage/web-photo-retention.js'
import { savePhotoClarification, scopedPhotoDialogue } from '../../src/turn/photo-context.js'
import {
  type PhotoPreparationFailure,
  type PhotoResolutionGate,
  type PhotoResolutionPlan,
  photoPreparationFailureSchema
} from '../../src/turn/photo-resolution-types.js'
import { pruneRecords as prune8496700 } from '../fixtures/retention/8496700/retention.js'
import { tmpStorage } from '../support/tmp.js'

const start = Date.parse('2026-01-01T00:00:00.000Z')
const clock =
  (ms = 0) =>
  () =>
    new Date(start + ms)
const span = {
  position: 1,
  kind: 'current',
  role: 'user',
  verbatim: 'fixture',
  range: { start: 0, end: 7 },
  passageHash: 'a'.repeat(64)
} as const
const photo = {
  decision: 'photo',
  primary: span,
  intent: span,
  depiction: 'photo',
  requestedCount: 2,
  replyMode: 'mixed'
} as const satisfies PhotoResolutionPlan

function fixture() {
  const storage = tmpStorage()
  const { chatId } = ensureChat(storage, { waId: 'fixture@lid', type: 'dm' }, clock())
  setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' })
  const binding = { chatId, senderId: 'fixture-member', routeId: 'fixture-route', mid: 'next' }
  function attempt(
    mid: string,
    at = 0,
    gateKind: PhotoResolutionGate = 'candidate',
    senderId = binding.senderId,
    routeId = binding.routeId,
    selectedClarificationOriginMid?: string
  ) {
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
          text: selectedClarificationOriginMid ? 'This' : 'fixture request',
          selectedClarificationOriginMid,
          intent: gateKind === 'fast_path' ? 'positive' : 'ambiguous',
          gateKind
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
  const persist = (a: ReturnType<typeof attempt>, plan: PhotoResolutionPlan, at = 0) =>
    storage.tx((db) => persistPhotoResolution(db, a, plan, 'model', clock(at)))
  const read = (a: typeof binding) => storage.read((db) => readPhotoRequest(db, a))
  const continuation = (at = 0, b = binding) => storage.read((db) => readPhotoContinuation(db, b, clock(at)))
  function clarify(mid: string, at = 0, senderId = binding.senderId, routeId = binding.routeId) {
    const a = attempt(mid, at, 'candidate', senderId, routeId)
    expect(persist(a, { decision: 'clarify', reason: 'missing_subject' }, at)).toBe(true)
    storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO web_photo_clarification (chat_id,sender_id,origin_mid,route_id,forget_epoch,expires_at,prompt,choices)
       VALUES (?,?,?,?,0,?,'fixture','[]')`
        )
        .run(chatId, senderId, mid, routeId, clock(at + 600_000)().toISOString())
    )
    closeTurn(storage, { turnId: a.turnId, state: 'delivered', reply: 'fixture clarification' }, clock(at))
    return a
  }
  function unavailable(mid: string, at = 0, outcome = 'unavailable') {
    const a = attempt(mid, at)
    expect(persist(a, photo, at)).toBe(true)
    storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO tool_call (turn_id,tool,source,started_at,duration_ms,outcome)
       VALUES (?,'send_photo','policy',?,0,?)`
        )
        .run(a.turnId, clock(at)().toISOString(), outcome)
    )
    closeTurn(storage, { turnId: a.turnId, state: 'delivered', reply: 'fixture reply' }, clock(at))
    return a
  }
  return { storage, binding, attempt, persist, read, continuation, clarify, unavailable }
}

describe('durable photo resolution', () => {
  it('stores an immutable decision without changing intent or freezing a subject', () => {
    const f = fixture()
    const a = f.attempt('a')
    expect(f.read(a)).toMatchObject({ intent: 'ambiguous', gateKind: 'candidate', resolutionState: 'pending' })
    expect(f.persist(a, photo)).toBe(true)
    expect(f.read(a)).toMatchObject({
      intent: 'ambiguous',
      resolutionState: 'authorized',
      resolutionPlan: photo,
      resolutionSource: 'model',
      requestedCount: 2,
      subject: null
    })
    expect(f.persist(a, { decision: 'facts_only' })).toBe(false)
    expect(f.read(a)?.resolutionPlan).toEqual(photo)
  })

  it('reads nullable legacy rows and makes their first resolution immutable', () => {
    const f = fixture()
    const a = f.attempt('a')
    f.storage.tx((db) =>
      db.exec("UPDATE web_photo_ingress SET gate_kind=NULL,resolution_state=NULL WHERE inbound_mid='a'")
    )
    expect(f.read(a)).toMatchObject({
      intent: 'ambiguous',
      gateKind: null,
      resolutionState: null,
      resolutionPlan: null
    })
    expect(f.persist(a, photo)).toBe(true)
    expect(f.persist(a, { decision: 'clarify', reason: 'missing_subject' })).toBe(false)
  })

  it('rejects wrong binding, fence, epoch, deadline and cancelled attempts', () => {
    const f = fixture()
    const a = f.attempt('a')
    for (const b of [
      { routeId: 'wrong' },
      { senderId: 'wrong' },
      { fence: 'wrong' },
      { turnId: 'wrong' },
      { mid: 'wrong' }
    ]) {
      expect(f.persist({ ...a, ...b }, photo)).toBe(false)
    }
    expect(f.persist(a, photo, 45_000)).toBe(false)
    f.storage.tx((db) =>
      db.prepare("UPDATE web_photo_ingress SET cancelled_at=? WHERE inbound_mid='a'").run(clock()().toISOString())
    )
    expect(f.persist(a, photo)).toBe(false)
    expect(f.storage.read((db) => hasPhotoAuthority(db, a, a.turnId, a.fence, clock()))).toBe(false)
    const b = f.attempt('b')
    f.storage.tx((db) => forgetBarrier(db, b.chatId, clock()))
    expect(f.persist(b, photo)).toBe(false)
  })

  it('keeps facts-only terminal and authorizes legacy fast-path freeze without a semantic plan', () => {
    const f = fixture()
    const a = f.attempt('a')
    expect(f.persist(a, { decision: 'facts_only' })).toBe(true)
    expect(f.read(a)).toMatchObject({
      resolutionState: 'facts_only',
      resolutionPlan: { decision: 'facts_only' },
      requestedCount: null
    })
    const freeze = (attempt: typeof a) =>
      f.storage.tx((db) =>
        freezePhotoSubject(db, attempt, { text: 'fixture', depiction: 'photo', evidence: {} }, clock())
      )
    expect(freeze(a)).toBe(false)
    const b = f.attempt('b', 0, 'fast_path')
    expect(freeze(b)).toBe(true)
    expect(f.read(b)).toMatchObject({
      resolutionState: 'authorized',
      resolutionSource: 'policy',
      requestedCount: 1,
      resolutionPlan: null
    })
  })

  it('rejects malformed and inconsistent plans without allowing a fresh decision', () => {
    const f = fixture()
    const a = f.attempt('a')
    expect(f.persist(a, photo)).toBe(true)
    for (const value of [
      'not JSON',
      '{}',
      '{"decision":"facts_only"}',
      JSON.stringify({ ...photo, requestedCount: 3 })
    ]) {
      f.storage.tx((db) => {
        db.pragma('ignore_check_constraints = ON')
        try {
          db.prepare('UPDATE web_photo_ingress SET resolution_plan=? WHERE inbound_mid=?').run(value, a.mid)
        } finally {
          db.pragma('ignore_check_constraints = OFF')
        }
      })
      expect(f.read(a)).toBeUndefined()
      expect(f.persist(a, photo)).toBe(false)
    }
  })

  it('scrubs private plans on forget and window expiry while retaining the dedup row', () => {
    for (const forget of [true, false]) {
      const f = fixture()
      const a = f.attempt('a')
      expect(f.persist(a, photo)).toBe(true)
      f.storage.tx((db) => {
        if (forget) forgetBarrier(db, a.chatId, clock(1))
        else prunePhotoEvidence(db, clock(2)().toISOString(), clock(1)().toISOString(), clock(-1)().toISOString())
      })
      expect(
        f.storage.read((db) =>
          db
            .prepare('SELECT resolution_plan,cancelled_at,resolution_state FROM web_photo_ingress WHERE inbound_mid=?')
            .get(a.mid)
        )
      ).toMatchObject({ resolution_plan: null, cancelled_at: expect.any(String), resolution_state: 'authorized' })
      expect(f.read(a)).toMatchObject({ resolutionState: 'authorized', resolutionPlan: null, subject: null })
      expect(f.storage.read((db) => hasPhotoAuthority(db, a, a.turnId, a.fence, clock(2)))).toBe(false)
      expect(f.persist(a, photo)).toBe(false)
      expect(admitPhotoIngress(f.storage, a, { kind: 'pass' }, clock())).toEqual({ kind: 'owned', fresh: false })
    }
  })
})

describe('bounded photo continuation', () => {
  it('binds a deictic selection at admission and refuses a replacement live clarification', () => {
    const f = fixture()
    const origin = f.clarify('original', 1)
    const selection = f.attempt('select', 2, 'clarification_candidate', undefined, undefined, origin.mid)
    const expected = createHash('sha256').update(origin.mid).digest('hex')
    expect(f.read(selection)?.selectedClarificationOriginHash).toBe(expected)
    expect(f.persist(selection, photo, 2)).toBe(false)
    expect(
      admitPhotoIngress(
        f.storage,
        selection,
        {
          kind: 'owned',
          origin: 'natural',
          text: 'This',
          intent: 'ambiguous',
          gateKind: 'clarification_candidate',
          deadline: clock(45_000)().toISOString(),
          selectedClarificationOriginMid: 'different'
        },
        clock(2)
      )
    ).toEqual({ kind: 'owned', fresh: false })
    expect(f.read(selection)?.selectedClarificationOriginHash).toBe(expected)
    f.storage.tx((db) => db.prepare('DELETE FROM web_photo_clarification WHERE chat_id=?').run(selection.chatId))
    const replacement = f.clarify('replacement', 3)
    expect(f.continuation(4)).toEqual({ originMid: replacement.mid, kind: 'clarification' })
    expect(
      f.persist(selection, { ...photo, continuation: { originMid: replacement.mid, kind: 'clarification' } }, 4)
    ).toBe(false)
    expect(f.read(selection)?.resolutionState).toBe('pending')
    expect(f.persist(selection, { decision: 'clarify', reason: 'missing_subject' }, 4)).toBe(true)
    expect(f.continuation(4)).toEqual({ originMid: replacement.mid, kind: 'clarification' })
  })

  it('consumes the exact clarification selected at admission', () => {
    const f = fixture()
    const origin = f.clarify('clarification', 1)
    const selection = f.attempt('select', 2, 'clarification_candidate', undefined, undefined, origin.mid)
    const plan = { ...photo, continuation: { originMid: origin.mid, kind: 'clarification' } } as const
    expect(f.persist(selection, plan, 2)).toBe(true)
    expect(f.read(selection)?.resolutionPlan).toEqual(plan)
    expect(f.continuation(3)).toBeUndefined()
  })

  it.each(['forget', 'prune'])('scrubs the selected clarification hash through the old-core %s barrier', (mode) => {
    const f = fixture()
    const origin = f.clarify('clarification', 1)
    const selection = f.attempt('select', 2, 'clarification_candidate', undefined, undefined, origin.mid)
    expect(f.read(selection)?.selectedClarificationOriginHash).toBe(
      createHash('sha256').update(origin.mid).digest('hex')
    )
    if (mode === 'forget') {
      f.storage.tx((db) =>
        db
          .prepare('INSERT INTO memory_cursor (chat_id,through_message_id,forget_epoch,updated_at) VALUES (?,0,1,?)')
          .run(selection.chatId, clock(3)().toISOString())
      )
    } else {
      prune8496700(f.storage, { retentionDays: 90, diagnosticsHours: 72, windowDays: 1 }, { now: clock(2 * 86400_000) })
    }
    expect(f.read(selection)?.selectedClarificationOriginHash).toBeNull()
  })

  it('prefers a live clarification, consumes exact origin once and excludes the current MID', () => {
    const f = fixture()
    f.unavailable('unavailable')
    const origin = f.clarify('clarify', 1)
    expect(f.continuation(2)).toEqual({ originMid: origin.mid, kind: 'clarification' })
    expect(f.continuation(2, origin)).toEqual({ originMid: 'unavailable', kind: 'unavailable' })
    const a = f.attempt('a', 2)
    const plan = { ...photo, continuation: { originMid: origin.mid, kind: 'clarification' } } as const
    expect(f.persist({ ...a, fence: 'wrong' }, plan, 2)).toBe(false)
    expect(f.continuation(2)).toEqual(plan.continuation)
    expect(f.persist(a, plan, 2)).toBe(true)
    const b = f.attempt('b', 3)
    expect(f.persist(b, plan, 3)).toBe(false)
    expect(f.read(b)?.resolutionState).toBe('pending')
    expect(f.continuation(3)).toEqual({ originMid: 'unavailable', kind: 'unavailable' })
  })

  it('reads only same-member authored origins still within the configured conversation window', () => {
    const f = fixture()
    const origin = f.unavailable('origin', 1)
    const limits = { historyEnabled: true, maxMessages: 2, windowDays: 1 }
    const read = (override: Partial<typeof limits> = {}) =>
      f.storage.read((db) => readPhotoContinuation(db, f.binding, clock(2), { ...limits, ...override }))
    expect(read()).toEqual({ originMid: origin.mid, kind: 'unavailable' })
    expect(read({ historyEnabled: false })).toBeUndefined()
    expect(read({ maxMessages: 0 })).toBeUndefined()
    expect(read({ maxMessages: 1 })).toBeUndefined()
    expect(read({ windowDays: 0 })).toBeUndefined()
    f.storage.tx((db) =>
      db
        .prepare('UPDATE session_message SET content=? WHERE chat_id=? AND mid=?')
        .run('edited fixture', origin.chatId, origin.mid)
    )
    expect(read()).toBeUndefined()
    f.storage.tx((db) =>
      db
        .prepare('UPDATE session_message SET content=?,sender_id=? WHERE chat_id=? AND mid=?')
        .run('fixture request', 'different-member', origin.chatId, origin.mid)
    )
    expect(read()).toBeUndefined()
    f.storage.tx((db) =>
      db.prepare('DELETE FROM session_message WHERE chat_id=? AND mid=?').run(origin.chatId, origin.mid)
    )
    expect(read()).toBeUndefined()
  })

  it('falls back to the latest retained unavailable origin if the clarification source fell outside the window', () => {
    const f = fixture()
    const clarification = f.clarify('clarification', 1)
    const recent = f.unavailable('unavailable', 2)
    const read = (maxMessages: number) =>
      f.storage.read((db) =>
        readPhotoContinuation(db, f.binding, clock(3), { historyEnabled: true, maxMessages, windowDays: 1 })
      )
    expect(read(4)).toEqual({ originMid: clarification.mid, kind: 'clarification' })
    expect(read(2)).toEqual({ originMid: recent.mid, kind: 'unavailable' })
    expect(read(1)).toBeUndefined()
  })

  it('rolls back the current plan when the exact origin cannot be consumed', () => {
    const f = fixture()
    const origin = f.clarify('clarify')
    const a = f.attempt('a', 1)
    const plan = { ...photo, continuation: { originMid: origin.mid, kind: 'clarification' } } as const
    f.storage.tx((db) =>
      db.exec(`CREATE TRIGGER block_consume BEFORE UPDATE OF continuation_consumed_by ON web_photo_ingress
      WHEN OLD.inbound_mid='clarify' BEGIN SELECT RAISE(IGNORE); END`)
    )
    expect(f.persist(a, plan, 1)).toBe(false)
    expect(f.read(a)?.resolutionState).toBe('pending')
    expect(f.continuation(1)).toEqual(plan.continuation)
  })

  it('keeps legacy exact confirmation one-shot and frozen', () => {
    const f = fixture()
    const origin = f.clarify('clarify')
    const confirmation = { originMid: origin.mid, subject: { text: 'fixture', depiction: 'photo', evidence: {} } }
    const input = { ...f.binding, evidenceHash: 'b'.repeat(64) }
    const decision = {
      kind: 'owned',
      origin: 'clarification',
      deadline: clock(45_000)().toISOString(),
      text: 'fixture',
      confirmation
    } as const
    expect(admitPhotoIngress(f.storage, input, decision, clock(1))).toEqual({ kind: 'owned', fresh: true })
    expect(f.read(input)).toMatchObject({
      subject: 'fixture',
      depiction: 'photo',
      intent: 'positive',
      gateKind: 'fast_path',
      resolutionState: 'authorized',
      resolutionSource: 'policy',
      requestedCount: 1,
      resolutionPlan: null
    })
    expect(f.continuation(1)).toBeUndefined()
    expect(admitPhotoIngress(f.storage, input, decision, clock(1))).toEqual({ kind: 'owned', fresh: false })
    expect(() => admitPhotoIngress(f.storage, { ...input, mid: 'another' }, decision, clock(1))).toThrow(
      'photo clarification expired'
    )
  })

  it('expires both origin kinds and ignores unavailable-looking non-outcomes', () => {
    const f = fixture()
    f.unavailable('refused', 0, 'refused')
    f.unavailable('timeout', 0, 'timeout')
    f.unavailable('error', 0, 'error')
    expect(f.continuation(0)).toBeUndefined()
    f.unavailable('unavailable', 1)
    expect(f.continuation(120_000)).toEqual({ originMid: 'unavailable', kind: 'unavailable' })
    expect(f.continuation(120_001)).toBeUndefined()
    f.clarify('clarify', 130_000)
    expect(f.continuation(729_999)).toEqual({ originMid: 'clarify', kind: 'clarification' })
    expect(f.continuation(730_000)).toBeUndefined()
  })

  it('accepts finite typed discovery failures on delivered authorized origins, newest first', () => {
    const f = fixture()
    for (const [index, reason] of photoPreparationFailureSchema.options.entries()) {
      const outcome = reason === 'provider_timeout' || reason === 'budget_exhausted' ? 'timeout' : 'error'
      const origin = f.unavailable('typed-' + index, index + 1, outcome)
      f.storage.tx((db) =>
        db.prepare('UPDATE tool_call SET photo_failure_reason=? WHERE turn_id=?').run(reason, origin.turnId)
      )
      expect(f.continuation(index + 1)).toEqual({ originMid: origin.mid, kind: 'unavailable' })
    }
    f.unavailable('generic', 10, 'error')
    expect(f.continuation(10)).toEqual({ originMid: 'typed-6', kind: 'unavailable' })
    const a = f.attempt('next-photo', 11)
    expect(f.persist(a, { ...photo, continuation: { originMid: 'typed-6', kind: 'unavailable' } }, 11)).toBe(true)
    expect(f.continuation(11)).toEqual({ originMid: 'typed-5', kind: 'unavailable' })
  })

  it('rejects unavailable audit rows without delivered photo authorization or with a receipt', () => {
    const f = fixture()
    function audit(
      mid: string,
      change: (a: ReturnType<typeof f.attempt>) => void,
      reason: PhotoPreparationFailure | null = 'provider_timeout'
    ) {
      const a = f.unavailable(mid, 1, reason ? 'timeout' : 'unavailable')
      f.storage.tx((db) =>
        db.prepare('UPDATE tool_call SET photo_failure_reason=? WHERE turn_id=?').run(reason, a.turnId)
      )
      change(a)
      expect(f.continuation(2)).toBeUndefined()
    }
    for (const state of ['running', 'failed', 'interrupted']) {
      audit('turn-' + state, (a) =>
        f.storage.tx((db) =>
          db
            .prepare('UPDATE turn SET state=?,ended_at=? WHERE turn_id=?')
            .run(state, state === 'running' ? null : clock(1)().toISOString(), a.turnId)
        )
      )
    }
    for (const state of ['pending', 'facts_only', 'clarify', null]) {
      audit('resolution-' + state, (a) =>
        f.storage.tx((db) =>
          db
            .prepare(
              'UPDATE web_photo_ingress SET resolution_state=?,resolution_plan=NULL,resolution_source=NULL,requested_count=NULL WHERE inbound_mid=?'
            )
            .run(state, a.mid)
        )
      )
    }
    audit('receipt', (a) =>
      f.storage.tx((db) =>
        db.prepare("UPDATE tool_call SET receipt_id='fixture-receipt' WHERE turn_id=?").run(a.turnId)
      )
    )
    audit('wrong-epoch', (a) =>
      f.storage.tx((db) => db.prepare('UPDATE web_photo_ingress SET forget_epoch=1 WHERE inbound_mid=?').run(a.mid))
    )
    audit(
      'legacy-unavailable-running',
      (a) =>
        f.storage.tx((db) => db.prepare("UPDATE turn SET state='running',ended_at=NULL WHERE turn_id=?").run(a.turnId)),
      null
    )
    const legacy = f.unavailable('legacy-positive', 1)
    f.storage.tx((db) =>
      db
        .prepare(
          "UPDATE web_photo_ingress SET resolution_state=NULL,gate_kind=NULL,intent_kind='positive',resolution_plan=NULL,resolution_source=NULL,requested_count=NULL WHERE inbound_mid=?"
        )
        .run(legacy.mid)
    )
    expect(f.continuation(2)).toEqual({ originMid: legacy.mid, kind: 'unavailable' })
  })

  it('supersedes older continuations without deleting the current origin or another route/member', () => {
    const f = fixture()
    f.unavailable('old')
    const current = f.clarify('current', 1)
    f.clarify('other', 1, 'other-member')
    const otherRoute = f.attempt('other-route', 1, 'candidate', f.binding.senderId, 'different-route')
    expect(f.persist(otherRoute, photo, 1)).toBe(true)
    f.storage.tx((db) =>
      db
        .prepare(
          "INSERT INTO tool_call (turn_id,tool,source,started_at,duration_ms,outcome) VALUES (?,'send_photo','policy',?,0,'unavailable')"
        )
        .run(otherRoute.turnId, clock(1)().toISOString())
    )
    closeTurn(f.storage, { turnId: otherRoute.turnId, state: 'delivered', reply: 'fixture reply' }, clock(1))
    f.storage.tx((db) => clearPhotoContinuation(db, current, clock(2)))
    expect(f.continuation(2, current)).toBeUndefined()
    expect(f.continuation(2)).toEqual({ originMid: current.mid, kind: 'clarification' })
    expect(f.continuation(2, { ...f.binding, senderId: 'other-member' })).toEqual({
      originMid: 'other',
      kind: 'clarification'
    })
    expect(f.continuation(2, { ...f.binding, routeId: 'different-route' })).toEqual({
      originMid: otherRoute.mid,
      kind: 'unavailable'
    })
  })

  it('supersedes running and pending origins before they can finish with an unavailable result or clarification', () => {
    const f = fixture()
    const running = f.attempt('running')
    expect(f.persist(running, photo)).toBe(true)
    const pending = f.attempt('pending')
    const unrelated = { ...f.binding, mid: 'unrelated', evidenceHash: 'a'.repeat(64) }
    expect(
      admitPhotoIngress(f.storage, unrelated, { kind: 'pass', authoredText: 'fixture topic change' }, clock(1), (db) =>
        clearPhotoContinuation(db, unrelated, clock(1))
      )
    ).toEqual({ kind: 'pass', fresh: true })

    // Supersession cannot cancel or prevent an already authorized delivery attempt.
    expect(f.storage.read((db) => hasPhotoAuthority(db, running, running.turnId, running.fence, clock(2)))).toBe(true)
    expect(f.read(running)?.resolutionPlan).toEqual(photo)
    f.storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO tool_call (turn_id,tool,source,started_at,duration_ms,outcome,photo_failure_reason)
       VALUES (?,'send_photo','policy',?,2,'timeout','provider_timeout')`
        )
        .run(running.turnId, clock()().toISOString())
    )
    expect(closeTurn(f.storage, { turnId: running.turnId, state: 'delivered', reply: 'fixture reply' }, clock(2))).toBe(
      true
    )
    expect(f.continuation(2)).toBeUndefined()

    // A resolver that was pending at the topic change may finish afterwards, but its
    // late clarification cannot become a new continuation grant.
    expect(f.persist(pending, { decision: 'clarify', reason: 'missing_subject' }, 3)).toBe(true)
    f.storage.tx((db) => {
      const scope = scopedPhotoDialogue(
        db,
        pending,
        readPhotoRequest(db, pending)!,
        null,
        { historyEnabled: true, maxMessages: 100, windowDays: 30 },
        clock(3)
      )
      savePhotoClarification(db, pending, scope, clock(3))
    })
    expect(f.storage.read((db) => db.prepare('SELECT origin_mid FROM web_photo_clarification').pluck().get())).toBe(
      pending.mid
    )
    expect(f.continuation(3)).toBeUndefined()
    const next = f.attempt('next-attempt', 4)
    for (const continuation of [
      { originMid: running.mid, kind: 'unavailable' },
      { originMid: pending.mid, kind: 'clarification' }
    ] as const)
      expect(f.persist(next, { ...photo, continuation }, 4)).toBe(false)
  })

  it('a delayed supersession preserves later arrivals, even with identical admission timestamps', () => {
    const f = fixture()
    const old = f.unavailable('old', 1)
    const current = f.attempt('current', 1)
    expect(f.persist(current, photo, 1)).toBe(true)
    const later = f.clarify('later', 1)
    f.storage.tx((db) => clearPhotoContinuation(db, current, clock(2)))
    expect(f.continuation(2)).toEqual({ originMid: later.mid, kind: 'clarification' })
    expect(
      f.storage.read((db) =>
        db.prepare('SELECT inbound_mid,continuation_consumed_by FROM web_photo_ingress ORDER BY rowid').all()
      )
    ).toEqual([
      { inbound_mid: old.mid, continuation_consumed_by: current.mid },
      { inbound_mid: current.mid, continuation_consumed_by: null },
      { inbound_mid: later.mid, continuation_consumed_by: null }
    ])
  })

  it('clears only the same member and route, revoking all recent unavailable origins', () => {
    const f = fixture()
    f.unavailable('first')
    f.unavailable('second', 1)
    f.clarify('other', 2, 'other-member')
    f.clarify('same', 2)
    expect(f.continuation(3, { ...f.binding, routeId: 'wrong' })).toBeUndefined()
    f.storage.tx((db) => clearPhotoContinuation(db, f.binding, clock(3)))
    expect(f.continuation(3)).toBeUndefined()
    expect(f.continuation(3, { ...f.binding, senderId: 'other-member' })).toEqual({
      originMid: 'other',
      kind: 'clarification'
    })
  })

  it('consumes an unavailable origin once and rejects prepared, cancelled or foreign origins', () => {
    const f = fixture()
    const origin = f.unavailable('unavailable')
    const a = f.attempt('a', 1)
    const plan = { ...photo, continuation: { originMid: origin.mid, kind: 'unavailable' } } as const
    const other = f.attempt('other', 1, 'candidate', 'other-member')
    expect(f.persist(other, plan, 1)).toBe(false)
    expect(f.persist(a, plan, 1)).toBe(true)
    expect(f.continuation(1)).toBeUndefined()
    const b = f.attempt('b', 2)
    expect(f.persist(b, plan, 2)).toBe(false)
    f.unavailable('prepared', 2)
    f.storage.tx((db) =>
      db.exec(
        "UPDATE web_photo_ingress SET preparation_call_id='call',preparation_receipt_id='receipt',file_sha256='hash' WHERE inbound_mid='prepared'"
      )
    )
    f.unavailable('cancelled', 3)
    f.storage.tx((db) => db.exec("UPDATE web_photo_ingress SET cancelled_at=created_at WHERE inbound_mid='cancelled'"))
    expect(f.continuation(4)).toBeUndefined()
  })
})
