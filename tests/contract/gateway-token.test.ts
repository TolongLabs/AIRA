import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { gatewayToken } from '../../src/gateway/token.js'
import { queueModel, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'

describe('legacy gateway authentication', () => {
  it('provisions once in warn mode and fails closed on missing or exposed keys in strict mode', () => {
    const root = tmpDir('gateway-key-')
    expect(gatewayToken(root, 'off')).toBeUndefined()
    expect(() => gatewayToken(root, 'on')).toThrow(/gateway/)
    const token = gatewayToken(root, 'warn')
    const path = join(root, 'agents/gateway.token')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(token).toMatch(/^[a-f0-9]{64}$/)
    expect(gatewayToken(root, 'warn')).toBe(token)
    expect(gatewayToken(root, 'on')).toBe(token)
    chmodSync(path, 0o644)
    expect(() => gatewayToken(root, 'on')).toThrow(/gateway/)
  })

  it('refuses linked keys and directories with incomplete owner permissions', () => {
    const root = tmpDir('gateway-private-')
    const dir = join(root, 'agents')
    mkdirSync(dir, { mode: 0o700 })
    const file = join(root, 'source')
    writeFileSync(file, 'a'.repeat(64) + '\n', { mode: 0o600 })
    symlinkSync(file, join(dir, 'gateway.token'))
    for (const mode of ['warn', 'on'] as const) expect(() => gatewayToken(root, mode)).toThrow(/gateway/)
    const other = tmpDir('gateway-readonly-')
    gatewayToken(other, 'warn')
    chmodSync(join(other, 'agents'), 0o500)
    try {
      expect(() => gatewayToken(other, 'on')).toThrow(/gateway/)
    } finally {
      chmodSync(join(other, 'agents'), 0o700)
    }
  })

  it('keeps off mode credential-free and silent', async () => {
    const { baseUrl, logs, dataDir } = await startApp(queueModel([]), {
      config: (c) => {
        c.gateway.requireToken = 'off'
      }
    })
    const response = await fetch(baseUrl + '/v1/aira/context', { method: 'POST', body: '{}' })
    expect(response.status).not.toBe(401)
    expect(existsSync(join(dataDir, 'agents/gateway.token'))).toBe(false)
    expect(JSON.stringify(logs)).not.toContain('gateway.token_missing')
  })

  it('warns without leaking credentials or interrupting legacy requests', async () => {
    const { baseUrl, logs, dataDir } = await startApp(queueModel([]), {
      config: (c) => {
        c.gateway.requireToken = 'warn'
      }
    })
    const token = readFileSync(join(dataDir, 'agents/gateway.token'), 'utf8').trim()
    const accepted = await fetch(baseUrl + '/v1/aira/context', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body: '{}'
    })
    expect(accepted.status).not.toBe(401)
    expect(JSON.stringify(logs)).not.toContain('gateway.token_missing')
    const response = await fetch(baseUrl + '/v1/aira/context', { method: 'POST', body: '{}' })
    expect(response.status).not.toBe(401)
    expect(JSON.stringify(logs)).toContain('gateway.token_missing')
    expect(JSON.stringify(logs)).toContain('/v1/aira/context')
    expect(JSON.stringify(logs)).not.toContain(token)
  })

  it('refuses every protected request before the body arrives', async () => {
    const dataDir = tmpDir('gateway-auth-')
    const token = gatewayToken(dataDir, 'warn')
    const { baseUrl } = await startApp(queueModel([]), {
      dataDir,
      config: (c) => {
        c.gateway.requireToken = 'on'
      }
    })
    for (const path of [
      'chat/completions',
      'aira/context',
      'aira/autofetch',
      'aira/autofetch/claim',
      'aira/autofetch/complete'
    ]) {
      const url = baseUrl + '/v1/' + path
      for (const header of [{}, { authorization: 'Bearer wrong' }]) {
        const status = await new Promise<number | undefined>((resolve, reject) => {
          const req = request(url, { method: 'POST', headers: { 'content-length': '100', ...header } }, (res) => {
            res.resume()
            resolve(res.statusCode)
            req.destroy()
          })
          req.on('error', reject)
          req.setTimeout(1500, () => req.destroy(new Error('read body before authentication')))
          req.flushHeaders()
        })
        expect(status).toBe(401)
      }
      expect(
        (await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' })).status
      ).not.toBe(401)
    }
    expect((await fetch(baseUrl + '/health')).status).toBe(200)
  })
})
