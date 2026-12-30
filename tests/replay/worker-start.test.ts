// A core that never becomes ready uses up no attempt of a job (docs/trd/deployment.md#prepare).
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { App } from '../../src/app.js'
import { enqueueJob } from '../../src/storage/leases.js'
import { msg, queueModel, startApp } from '../support/app.js'

afterEach(() => vi.useRealTimers())

const jobs = (app: App, table: 'research_job' | 'memory_job') =>
  app.storage.read((db) => db.prepare(`SELECT state, attempts FROM ${table}`).all()) as {
    state: string
    attempts: number
  }[]

describe('job workers', () => {
  it('lease nothing until the core has started completely', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const chat = await startApp(queueModel([{ text: 'hello' }]), { completeStartup: false })
    await chat.gateway.send(msg('early-research', '/research an invented topic'))
    chat.app.storage.tx((db) =>
      enqueueJob(db, 'memory_job', {
        jobId: 'early-memory',
        chatId: chat.chatId,
        payload: JSON.stringify({ kind: 'episode', fromId: 1, throughId: 1 })
      })
    )
    await vi.advanceTimersByTimeAsync(60_000)
    const queued = [{ state: 'queued', attempts: 0 }]
    expect(jobs(chat.app, 'research_job')).toEqual(queued)
    expect(jobs(chat.app, 'memory_job')).toEqual(queued)

    chat.app.completeStartup()
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.waitFor(() => {
      expect(jobs(chat.app, 'research_job')[0]?.attempts).toBe(1)
      expect(jobs(chat.app, 'memory_job')[0]?.attempts).toBe(1)
    })
  })
})
