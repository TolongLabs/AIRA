import { chmodSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeInstallEnv } from '../../scripts/deploy-host.js'
import { checkInstall, writeAtomic } from '../../scripts/updater/safe.js'
import { tmpDir } from '../support/tmp.js'

afterEach(() => vi.restoreAllMocks())

/** Puts a link where the next temporary file would go. */
function plant(dir: string, name: string): string {
  const uuid = '00000000-0000-4000-8000-000000000000'
  vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid)
  const elsewhere = join(tmpDir(), 'elsewhere')
  writeFileSync(elsewhere, 'kept')
  symlinkSync(elsewhere, join(dir, `${name}.${process.pid}.${uuid}.tmp`))
  return elsewhere
}

describe('temporary files', () => {
  it('are never written through a link planted at their name', async () => {
    const dir = tmpDir()
    const elsewhere = plant(dir, '.env')
    await expect(writeAtomic(join(dir, '.env'), 'secret', 0o600)).rejects.toThrow('EEXIST')
    await expect(writeInstallEnv(join(dir, '.env'), 'image', 'sha-1')).rejects.toThrow('EEXIST')
    expect(readFileSync(elsewhere, 'utf8')).toBe('kept')
  })

  it('leave a private file and nothing else behind', async () => {
    const dir = tmpDir()
    await writeAtomic(join(dir, 'file'), 'text', 0o600)
    expect(readdirSync(dir)).toEqual(['file'])
    expect(statSync(join(dir, 'file')).mode & 0o777).toBe(0o600)
  })
})

describe('the install check', () => {
  it('accepts own regular files and a folder without them', async () => {
    const dir = tmpDir()
    await expect(checkInstall(dir)).resolves.toBeUndefined()
    writeFileSync(join(dir, '.env'), '')
    chmodSync(join(dir, '.env'), 0o600)
    await expect(checkInstall(dir)).resolves.toBeUndefined()
  })

  it('refuses a linked folder and a file of another owner', async () => {
    const dir = tmpDir()
    const link = join(tmpDir(), 'install')
    symlinkSync(dir, link)
    await expect(checkInstall(link)).rejects.toThrow('is a link')
    writeFileSync(join(dir, '.env'), '')
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1)
    await expect(checkInstall(dir)).rejects.toThrow('another owner')
  })
})
