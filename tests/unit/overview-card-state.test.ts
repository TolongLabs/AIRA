import { describe, expect, it } from 'vitest'
import { cardState, standaloneUnits } from '../../site/src/dashboard/card-state.js'
import { CoreError, type CoreHealth } from '../../site/src/lib/core.js'

const isEmpty = (rows: number[]) => rows.length === 0

describe('overview card state', () => {
  it('maps each read to exactly one state', () => {
    expect(cardState({}, isEmpty)).toEqual({ status: 'loading' })
    expect(cardState({ data: null }, isEmpty)).toEqual({ status: 'loading' })
    expect(cardState({ data: [1] }, isEmpty)).toEqual({ status: 'ready', data: [1] })
    expect(cardState({ data: [] }, isEmpty)).toEqual({ status: 'empty', data: [] })
  })

  it('separates a refused credential from a silent source', () => {
    const retry = () => undefined
    for (const status of [401, 403])
      expect(cardState({ error: new CoreError(status, 'refused') }, isEmpty, retry)).toEqual({ status: 'denied' })
    for (const error of [new CoreError(503, 'unavailable'), new TypeError('failed'), true])
      expect(cardState({ error }, isEmpty, retry)).toEqual({ status: 'offline', retry })
  })

  it('keeps data a source already answered with', () => {
    expect(cardState({ data: [1], error: 'late failure' }, isEmpty)).toEqual({ status: 'ready', data: [1] })
  })
})

describe('standalone service units', () => {
  const health = (patch: Partial<CoreHealth>): CoreHealth => ({
    status: 'ready',
    version: '0.0.0',
    activeTurns: 0,
    roles: {},
    ...patch
  })
  const hermes = (state: 'connected' | 'disconnected') => ({
    state,
    adapterVersion: null,
    profile: null,
    verifiedAt: null
  })

  it('counts three units, each online only when health proves it', () => {
    expect(standaloneUnits(health({ configuration: 'configured', hermes: hermes('connected') }))).toEqual({
      'AIRA Core': 'active',
      'Reply Model': 'active',
      'WhatsApp Route': 'active'
    })
    expect(
      standaloneUnits(
        health({ status: 'starting', configuration: 'pending_activation', hermes: hermes('disconnected') })
      )
    ).toEqual({ 'AIRA Core': 'inactive', 'Reply Model': 'inactive', 'WhatsApp Route': 'inactive' })
    expect(Object.values(standaloneUnits(health({})))).toEqual(['active', 'inactive', 'inactive'])
  })
})
