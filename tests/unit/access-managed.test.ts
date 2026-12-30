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
})
