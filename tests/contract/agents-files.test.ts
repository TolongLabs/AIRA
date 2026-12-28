import { existsSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createFiles } from '../../src/agents/files.js'
import { agentFixture } from '../support/agents.js'

function setup() {
  const f = agentFixture()
  const { runtime, storage, dm, store, session, actor, caller } = f
  const at = runtime.now().toISOString()
  const expires = new Date(runtime.now().getTime() + 23 * 3600000).toISOString()
  const requestId = storage.tx((db) => {
    const message = store.add(db, 'message', {
      session_id: session,
      kind: 'instruction',
      state: 'picked_up',
      sender_subject_id: 'owner',
      origin_chat_id: dm,
      created_at: at,
      expires_at: expires,
      text_expires_at: expires,
      picked_up_at: at
    })
    return store.add(db, 'file', {
      message_id: message,
      connection_id: 'machine',
      target_chat_id: dm,
      state: 'requested',
      expires_at: expires
    })
  })
  const check = vi.fn()
  const queue = vi.fn(() => 'receipt')
  const files = createFiles(runtime, { check }, { queue })
  const start = (filename = 'fixture.txt', bytes = 4) =>
    files.startFile(actor, { ...caller, filename, bytes, requestId })
  return { ...f, ...files, start, check, queue, requestId, path: join(f.root, 'agents', 'files', requestId) }
}

async function* chunks(...parts: (string | Buffer)[]) {
  for (const part of parts) yield Buffer.from(part)
}

it('binds the single upload to exact bytes, agent, request and destination', async () => {
  const f = setup()
  expect(() => f.start('file.exe')).toThrow()
  expect(() => f.start('bad.pdf', 5242881)).toThrow()
  const { token, expires_at } = f.start('../../fixture ?.txt')
  expect(expires_at).toBe(new Date(f.runtime.now().getTime() + 600000).toISOString())
  expect(f.value('SELECT upload_hash FROM agent_file')).not.toEqual(token)
  const upload = f.storeFile(token, 4, chunks('a', '€'))
  await expect(f.storeFile(token, 4, chunks('late'))).rejects.toThrow()
  await upload
  expect(readFileSync(f.path, 'utf8')).toBe('a€')
  expect(statSync(f.path).mode & 0o777).toBe(0o600)
  expect(f.value('SELECT state FROM agent_file')).toBe('stored')
  expect(f.value('SELECT name FROM agent_file')).toMatch(/^[a-zA-Z0-9_-]+\.txt$/)
  expect(f.queue).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ chatId: f.dm, fileId: f.requestId, session: f.session, moment: 'file' })
  )
  await expect(f.storeFile(token, 4, chunks('late'))).rejects.toThrow()
  expect(f.queue).toHaveBeenCalledTimes(1)
})

it.each([
  ['bad.pdf', 4, Buffer.from('data')],
  ['bad.jpg', 4, Buffer.from('text')],
  ['bad.png', 4, Buffer.from('data')],
  ['bad.txt', 4, Buffer.from([0, 1, 2, 3])],
  ['bad.csv', 4, Buffer.from([1, 2, 3, 255])],
  ['bad.md', 2, Buffer.from('ok')],
  ['bad.json', 4, Buffer.from('xx')],
  ['bad.html', 4, Buffer.from('x'.repeat(5))]
] as const)('refuses invalid bytes or length for %s and clears partial files', async (name, length, bytes) => {
  const f = setup()
  const { token } = f.start(name)
  await expect(f.storeFile(token, length, chunks(bytes))).rejects.toThrow()
  expect(f.value('SELECT state FROM agent_file')).toBe('requested')
  expect(existsSync(f.path)).toBe(false)
  await expect(f.storeFile(token, 4, chunks('good'))).rejects.toThrow()
  expect(f.queue).not.toHaveBeenCalled()
})

it('recovers from interrupted streams at most three times', async () => {
  const f = setup()
  async function* broken() {
    yield Buffer.from('x')
    throw new Error('fixture')
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { token } = f.start()
    await expect(f.storeFile(token, 4, broken())).rejects.toThrow()
    expect(f.value('SELECT tries FROM agent_file')).toBe(attempt)
    expect(existsSync(f.path)).toBe(false)
  }
  expect(() => f.start()).toThrow()
})

it('cannot finish a stream once the connection has ended', async () => {
  const f = setup()
  const { token } = f.start()
  async function* interrupted() {
    yield Buffer.from('ab')
    f.endAccess({ connection: 'machine' }, 'user')
    yield Buffer.from('cd')
  }
  await expect(f.storeFile(token, 4, interrupted())).rejects.toThrow()
  expect(f.queue).not.toHaveBeenCalled()
  expect(existsSync(f.path)).toBe(false)
})

it('rejects a foreign session, an expired address and a failing disk guard', async () => {
  const f = setup()
  expect(() =>
    f.startFile(f.actor, { ...f.caller, session: 'foreign', requestId: f.requestId, filename: 'fixture.txt', bytes: 4 })
  ).toThrow()
  const { token } = f.start()
  f.advance(600000)
  await expect(f.storeFile(token, 4, chunks('data'))).rejects.toThrow()
  f.runtime.diskOk = () => false
  expect(() => f.start()).toThrow()
  expect(f.queue).not.toHaveBeenCalled()
})

it('reserves issued bytes against concurrent text writes, without double charging the upload', async () => {
  const f = setup()
  const occupied = join(f.root, 'agents', 'files', 'occupied')
  writeFileSync(occupied, '')
  truncateSync(occupied, 200 * 1024 * 1024 - 20)
  const { token } = f.start('fixture.txt', 4)
  expect(() => f.spool.write('extra', 'x', new Date(f.runtime.now().getTime() + 60_000))).toThrow('Spool unavailable')
  await f.storeFile(token, 4, chunks('test'))
  expect(f.queue).toHaveBeenCalledOnce()
})
