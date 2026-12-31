import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const MAX_YTDLP_STDOUT_BYTES = 8 * 1024 * 1024

/** What AIRA reads of a YouTube video. The full output's caption tracks can pass the stdout cap. */
export const YOUTUBE_FIELDS =
  '%(.{id,extractor_key,webpage_url,title,description,uploader,uploader_id,channel,channel_id,upload_date,' +
  'thumbnail,comment_count,duration,formats,is_live,live_status})j'

export function buildYtDlpArgs(
  url: string,
  timeoutMs: number,
  extraArgs: readonly string[] = [],
  fields?: string
): string[] {
  return [
    '--ignore-config',
    '--no-plugin-dirs',
    '--no-cache-dir',
    '--no-playlist',
    '--no-warnings',
    '--socket-timeout',
    String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    '--retries',
    '0',
    '--extractor-retries',
    '0',
    '--js-runtimes',
    'node',
    ...(fields ? ['--print', fields] : ['--dump-json']),
    '--skip-download',
    ...extraArgs,
    url
  ]
}

export function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    XDG_CACHE_HOME: home,
    XDG_CONFIG_HOME: home,
    TMPDIR: home
  }
}

export async function runYtDlp(
  binaryPath: string,
  url: string,
  timeoutMs: number,
  extraArgs: readonly string[] = [],
  fields?: string
): Promise<{ metadata: unknown } | { reason: string }> {
  const home = await mkdtemp(join(tmpdir(), 'aira-social-'))
  try {
    return await new Promise((resolve) => {
      const child = spawn(binaryPath, buildYtDlpArgs(url, timeoutMs, extraArgs, fields), {
        cwd: home,
        env: isolatedEnvironment(home),
        shell: false,
        stdio: ['ignore', 'pipe', 'ignore']
      })
      const output: Buffer[] = []
      let outputBytes = 0
      let failure: string | null = null
      let settled = false
      const finish = (result: { metadata: unknown } | { reason: string }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => {
        failure = 'timeout'
        child.kill('SIGKILL')
      }, timeoutMs)

      child.stdout?.on('data', (chunk: Buffer) => {
        outputBytes += chunk.byteLength
        if (outputBytes > MAX_YTDLP_STDOUT_BYTES) {
          failure = 'output_too_large'
          child.kill('SIGKILL')
          return
        }
        output.push(chunk)
      })
      child.once('error', (error: NodeJS.ErrnoException) => {
        finish({ reason: error.code === 'ENOENT' ? 'binary_missing' : 'spawn_error' })
      })
      child.once('close', (code) => {
        if (failure) {
          finish({ reason: failure })
          return
        }
        if (code !== 0) {
          finish({ reason: `exit_${code ?? 'unknown'}` })
          return
        }

        const line = Buffer.concat(output).toString('utf8').trim().split(/\r?\n/, 1)[0]
        if (!line) {
          finish({ reason: 'empty_output' })
          return
        }
        try {
          finish({ metadata: JSON.parse(line) as unknown })
        } catch {
          finish({ reason: 'invalid_json' })
        }
      })
    })
  } catch (error) {
    return { reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'binary_missing' : 'spawn_error' }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

export async function isYtDlpAvailable(binaryPath: string, timeoutMs = 10_000): Promise<boolean> {
  const home = await mkdtemp(join(tmpdir(), 'aira-social-check-'))
  try {
    return await new Promise((resolve) => {
      const child = spawn(binaryPath, ['--version'], {
        cwd: home,
        env: isolatedEnvironment(home),
        shell: false,
        stdio: 'ignore'
      })
      let settled = false
      const finish = (available: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(available)
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(false)
      }, timeoutMs)
      child.once('error', () => finish(false))
      child.once('close', (code) => finish(code === 0))
    })
  } catch {
    return false
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}
