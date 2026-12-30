import { type AccessOptions, createAccess } from '../../src/access/service.js'
import type { Storage } from '../../src/storage/database.js'
import { tmpDir, tmpStorage } from './tmp.js'

// Invented addresses only.
export const PHONE = '1234567@s.whatsapp.net'
export const LID = '12345678@lid'
export const OTHER_PHONE = '123456@s.whatsapp.net'
export const OTHER_LID = '123456789@lid'
export const START = Date.parse('2026-03-01T12:00:00.000Z')

export function harness(overrides: Partial<AccessOptions> = {}, dir = tmpDir()) {
  const storage: Storage = overrides.storage ?? tmpStorage({ dir })
  let time = START
  let binding: ReturnType<AccessOptions['binding']> = {
    installationId: 'a'.repeat(32),
    account: '12345678901',
    generation: 1,
    ready: true
  }
  const logs: unknown[] = []
  const cancelled: string[] = []
  const opened: unknown[] = []
  const runtime: AccessOptions['runtime'] = {
    load: async (grant) => ({
      epoch: grant.epoch,
      clock: time,
      seen: { serverTime: Math.floor(time / 1000), localAt: time }
    }),
    open: async (grant) => {
      opened.push(grant)
      return true
    }
  }
  const log = (event: string, fields?: unknown) => logs.push([event, fields])
  const options: AccessOptions = {
    storage,
    dataRoot: dir,
    now: () => new Date(time),
    binding: () => binding,
    runtime,
    checkCharacter: (character) => (character === 'sample' ? undefined : { status: 409, code: 'missing_character' }),
    cancelTurn: (chatId) => cancelled.push(chatId),
    logger: { info: log, warn: log, error: log },
    ...overrides
  }
  const access = createAccess(options)
  let mids = 0
  const report = (input: Partial<Parameters<typeof access.report>[0]> = {}) =>
    access.report({
      kind: 'dm',
      address: PHONE,
      mid: `mid-${++mids}`,
      sentAt: Math.floor(time / 1000),
      ...input
    } as Parameters<typeof access.report>[0])
  const scope = (index = 0) => access.list().requests[index]!
  const decision = (index = 0) => {
    const list = access.list()
    return { nonce: list.requests[index]!.nonce, policyRevision: list.policyRevision }
  }
  const approve = (index = 0) =>
    access.approve(scope(index).requestId, { ...decision(index), character: 'sample', characterRevision: 'r1' })
  const rows = <T = Record<string, unknown>>(sql: string, ...args: unknown[]) =>
    storage.read((db) => db.prepare(sql).all(...args) as T[])
  const turn = (input: Partial<Parameters<typeof access.admit>[0]> = {}) =>
    access.admit({
      generation: binding!.generation,
      epoch: rows<{ epoch: number }>("SELECT epoch FROM access_scope WHERE state='active'")[0]?.epoch ?? 1,
      kind: 'dm',
      chat: PHONE,
      sender: PHONE,
      mid: `turn-${++mids}`,
      sentAt: Math.floor(time / 1000),
      ...input
    })
  return {
    access,
    options,
    storage,
    dir,
    logs,
    cancelled,
    opened,
    report,
    scope,
    decision,
    approve,
    rows,
    turn,
    advance: (ms: number) => (time += ms),
    time: () => time,
    bind: (change: Partial<NonNullable<typeof binding>> | undefined) => {
      binding = change === undefined ? undefined : { ...binding!, ...change }
    }
  }
}
