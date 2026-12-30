import { describe, expect, it } from 'vitest'
import { managedRouteId } from '../../src/access/route-id.js'
import { createManagedGateway, type ManagedGatewayOptions } from '../../src/gateway/managed.js'
import { tmpStorage } from '../support/tmp.js'

// A managed turn may run only at the epoch that admitted it (docs/trd/access-requests.md#turns-and-delivery).

const binding = { installationId: 'a'.repeat(32), account: '12345678901', generation: 1, ready: true }

describe('managed permission', () => {
  it('requires exactly the admitted epoch', () => {
    const gateway = createManagedGateway({
      storage: tmpStorage(),
      link: { binding: () => binding },
      access: { grant: () => ({ epoch: 3 }) }
    } as unknown as ManagedGatewayOptions)
    const route = managedRouteId(binding)
    expect(gateway.mayRun('chat', route, 3)).toBe(true)
    expect(gateway.mayRun('chat', route, 1)).toBe(false)
    expect(gateway.mayRun('chat', route, undefined)).toBe(false)
  })

  it('judges every report of a batch, also after one that fails', async () => {
    const judged: string[] = []
    const errors: unknown[] = []
    const gateway = createManagedGateway({
      storage: tmpStorage(),
      link: { binding: () => binding, admits: () => 'ok' },
      access: {
        report: ({ mid }: { mid: string }) => {
          judged.push(mid)
          if (mid === 'bad') throw new Error('private detail')
          return 'stored'
        }
      },
      logger: { error: (...entry: unknown[]) => errors.push(entry) }
    } as unknown as ManagedGatewayOptions)
    const reports = ['bad', 'good'].map((mid) => ({ kind: 'dm', address: '1234567@s.whatsapp.net', mid, sentAt: 1 }))
    const runtimeId = '00000000-0000-4000-8000-000000000000'
    const answer = await gateway.handle('report', { schemaVersion: 3, runtimeId, generation: 1, reports })
    expect(judged).toEqual(['bad', 'good'])
    expect(answer).toMatchObject({ status: 500 })
    expect(JSON.stringify(errors)).not.toContain('private detail')
  })
})
