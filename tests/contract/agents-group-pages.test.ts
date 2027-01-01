import { expect, it } from 'vitest'
import { createAuthority } from '../../src/agents/authority.js'
import { createLifecycle } from '../../src/agents/lifecycle.js'
import { createMembership } from '../../src/agents/membership.js'
import { createOutbox, sweepDeliveries } from '../../src/agents/outbox.js'
import { AGENT_MOMENTS, type AgentMoment } from '../../src/agents/types.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { agentFixture } from '../support/agents.js'

/** Group pages of /dev, built at delivery. Synthetic names and ids. */
function fixture() {
  const f = agentFixture()
  const { runtime, storage, spool, store, endAccess, group } = f
  const other = ensureChat(storage, { waId: 'second@g.us', type: 'group' }).chatId
  setChatStatus(storage, { chatId: other, status: 'active', actor: 'fixture' })
  const membership = createMembership(runtime, ['bot'])
  const lines = () => Object.fromEntries(AGENT_MOMENTS.map((m) => [m, ['Line.']])) as Record<AgentMoment, string[]>
  const outbox = createOutbox(runtime, {
    store,
    spool,
    authority: createAuthority(runtime, membership),
    lines,
    gatewayToken: 'fixture',
    settings: () => ({ muted: false }),
    mentions: () => true
  })
  const ids: string[] = []
  function join(number: number, chat = group) {
    f.advance(1000)
    const id = storage.tx((db) => {
      const id = store.checkIn(db, 'machine', call(number)).id
      db.prepare('INSERT INTO agent_share VALUES (?,?,?,?)').run(
        id,
        chat,
        `run ${number}.`,
        runtime.now().toISOString()
      )
      return id
    })
    ids[number] = id
  }
  const call = (number: number) => ({ clientSessionId: 'synthetic-' + number, name: 'run ' + number, project: 'test' })
  function touch(number: number) {
    f.advance(1000)
    storage.tx((db) => store.checkIn(db, 'machine', call(number)))
  }
  /** The numbers and session numbers of one delivered page. */
  const rooms = () => {
    const members = [{ id: 'bot' }, { id: 'owner@lid' }, { id: 'guest@lid' }]
    membership.put('fixture@g.us', 'Fixture Room', members)
    membership.put('second@g.us', 'Second Room', members)
  }
  const queue = (number: number, chat = group, forSubject = 'owner') =>
    storage.tx((db) => outbox.queue(db, { class: 'reply', moment: 'slash', page: number, chatId: chat, forSubject }))
  function claim(id: string) {
    rooms()
    const text = outbox.claim(id, runtime.now())!.text
    return [...text.matchAll(/(\d+)\. \*run (\d+)\./g)].map((m) => [Number(m[1]), Number(m[2])] as const)
  }
  const page = (number: number, chat = group, subject = 'owner') => claim(queue(number, chat, subject))
  const leave = (number: number) => storage.tx(() => endAccess({ session: ids[number]! }, 'user'))
  const revoke = (number: number) =>
    storage.tx(() => endAccess({ share: { session: ids[number]!, chatId: group } }, 'user'))
  return { ...f, other, outbox, join, touch, queue, claim, page, leave, revoke }
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
/** Sessions 1 to 25, the newest first: number n holds session 26 - n. */
function full() {
  const f = fixture()
  for (const n of range(1, 25)) f.join(n)
  return f
}
const rows = (from: number, to: number) => range(from, to).map((n) => [n, 26 - n])

it('shows each of more than 20 shared sessions once', () => {
  const f = full()
  expect(f.page(1)).toEqual(rows(1, 20))
  expect(f.page(2)).toEqual(rows(21, 25))
})

it('keeps the order through a call between two pages', () => {
  const f = full()
  f.page(1)
  f.touch(1)
  f.touch(10)
  expect(f.page(2)).toEqual(rows(21, 25))
  // A new first page takes the new order.
  expect(f.page(1).slice(0, 3)).toEqual([
    [1, 10],
    [2, 1],
    [3, 25]
  ])
})

it('keeps every number after a departure and shows no departed session', () => {
  const f = full()
  f.page(1)
  f.leave(20)
  f.leave(3)
  expect(f.page(2)).toEqual(rows(21, 25).filter(([, run]) => run !== 3))
})

it('drops a revoked share and does not shift the rest', () => {
  const f = full()
  f.page(1)
  f.revoke(25)
  f.revoke(4)
  expect(f.page(2)).toEqual(rows(21, 25).filter(([, run]) => run !== 4))
})

it('leaves a session that joined between two pages for the next list', () => {
  const f = full()
  f.page(1)
  f.join(26)
  expect(f.page(2)).toEqual(rows(21, 25))
  expect(f.page(1)[0]).toEqual([1, 26])
})

it('keeps the order of two groups apart', () => {
  const f = full()
  f.storage.tx((db) =>
    db.prepare('INSERT INTO agent_share SELECT session_id,?,shown_name,created_at FROM agent_share').run(f.other)
  )
  f.page(1)
  f.touch(2)
  expect(f.page(1, f.other)[0]).toEqual([1, 2])
  f.touch(1)
  expect(f.page(2)).toEqual(rows(21, 25))
  expect(f.page(2, f.other).map(([, run]) => run)).toEqual([6, 5, 4, 3, 1])
})

it('takes a new order after 30 minutes', () => {
  const f = full()
  f.page(1)
  f.advance(29 * 60000)
  f.touch(1)
  expect(f.page(2)).toEqual(rows(21, 25))
  f.advance(60000)
  expect(f.page(2).map(([, run]) => run)).toEqual([6, 5, 4, 3, 2])
})

it('sends a page again in the order of its first try', () => {
  const f = full()
  const id = f.queue(1)
  expect(f.claim(id)).toEqual(rows(1, 20))
  expect(f.outbox.ack(id, 'fixture@g.us', 'failed', [])).toBe(true)
  f.touch(1)
  f.advance(5000)
  sweepDeliveries(f.runtime, f.runtime.now())
  expect(f.claim(id)).toEqual(rows(1, 20))
  expect(f.page(2)).toEqual(rows(21, 25))
})

it('keeps the lists of two people in one group apart', () => {
  const f = full()
  const guest = ensureChat(f.storage, { waId: 'guest@lid', type: 'dm' }).chatId
  setChatStatus(f.storage, { chatId: guest, status: 'active', actor: 'fixture' })
  const at = f.runtime.now().toISOString()
  f.storage.tx((db) => {
    db.prepare("INSERT INTO identity (wa_id,subject_id,created_at) VALUES ('guest@lid','guest',?)").run(at)
    db.prepare("INSERT INTO agent_person VALUES ('guest','allowed',?,'fixture',?)").run(guest, at)
    db.prepare(
      "INSERT INTO agent_connection VALUES ('laptop','guest','app','guest-box','codex',?,'active',NULL,?,?,NULL)"
    ).run(f.runtime.config.publicUrl + '/mcp', at, at)
    for (let n = 101; n <= 122; n++) {
      const call = { clientSessionId: 'guest-' + n, name: 'run ' + n, project: 'test' }
      const { id } = f.store.checkIn(db, 'laptop', call)
      db.prepare('INSERT INTO agent_share VALUES (?,?,?,?)').run(id, f.group, `run ${n}.`, at)
    }
  })
  f.page(1)
  const first = f.page(1, f.group, 'guest')
  const second = f.page(2, f.group, 'guest')
  expect([...first, ...second].map(([number]) => number)).toEqual(range(1, 22))
  expect([...first, ...second].map(([, run]) => run).sort((a, b) => a - b)).toEqual(range(101, 122))
  expect(f.page(2)).toEqual(rows(21, 25))
})

it.each(['junk', '[]', 'null', '{"at":1}'])('takes a new order when the saved one is %s', (saved) => {
  const f = full()
  f.page(1)
  f.storage.tx((db) => db.prepare('UPDATE agent_outbox SET reason=?').run(saved))
  f.touch(1)
  expect(f.page(2).map(([, run]) => run)).toEqual([6, 5, 4, 3, 2])
})

it('keeps the order for 30 minutes from a first page that went out late', () => {
  const f = full()
  const lifecycle = createLifecycle(f.runtime, { ...f, handoff: { expire: () => 0 } })
  const id = f.queue(1)
  f.advance(28 * 60000)
  expect(f.claim(id)).toEqual(rows(1, 20))
  f.touch(1)
  f.advance(3 * 60000)
  lifecycle.sweep(f.runtime.now())
  expect(f.page(2)).toEqual(rows(21, 25))
})

it('deletes a saved order soon after it expires, also when the delivery stays unknown', () => {
  const f = full()
  const lifecycle = createLifecycle(f.runtime, { ...f, handoff: { expire: () => 0 } })
  f.page(1)
  f.storage.tx((db) => db.prepare("UPDATE agent_outbox SET state='unknown',finished_at=created_at").run())
  const saved = () => f.value('SELECT count(*) FROM agent_outbox WHERE reason IS NOT NULL')
  f.advance(29 * 60000)
  lifecycle.sweep(f.runtime.now())
  expect(saved()).toBe(1)
  f.advance(60000)
  lifecycle.sweep(f.runtime.now())
  expect(saved()).toBe(0)
  expect(f.value('SELECT state FROM agent_outbox')).toBe('unknown')
})
