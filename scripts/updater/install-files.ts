import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { SafeError, writeAtomic } from './safe.js'

/** Updates or appends key=value pairs in a .env file while keeping all other lines intact. */
export function updateEnvContent(content: string, updates: Record<string, string>): string {
  const remaining = new Map(Object.entries(updates))
  const lines = content.length === 0 ? [] : content.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const next: string[] = []
  for (const line of lines) {
    const key = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1]
    if (key === undefined || !Object.hasOwn(updates, key)) next.push(line)
    else if (remaining.has(key)) {
      next.push(`${key}=${remaining.get(key)}`)
      remaining.delete(key)
    }
  }
  for (const [key, value] of remaining) next.push(`${key}=${value}`)
  return next.join('\n') + '\n'
}

/** Secrets live here: replaces the file atomically and keeps it readable by its owner only. */
export async function writeEnvFile(envFile: string, content: string): Promise<void> {
  await writeAtomic(envFile, content, 0o600)
}

export async function writeInstallEnv(envFile: string, image: string, version: string): Promise<void> {
  const existing = (await readOptional(envFile)) ?? ''
  await writeEnvFile(envFile, updateEnvContent(existing, { AIRA_IMAGE: image, AIRA_VERSION: version }))
}

export async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return undefined
    throw err
  }
}

/** Add defaults to an installed YAML document without resetting host-managed values.
 * Compose mounts are keyed by container destination, including after a host path change. */
export function applyHostConfigKeys(repoText: string, installText: string, compose = false): string {
  const installed = parseDocument(installText),
    defaults = parseDocument(repoText)
  if (installed.errors.length || defaults.errors.length || !isMap(installed.contents) || !isMap(defaults.contents))
    throw new SafeError('Invalid deployment YAML')
  let changed = false
  function merge(template: unknown, path: string[]) {
    if (!isMap(template)) return
    for (const item of template.items) {
      const key = String(item.key),
        where = [...path, key]
      const before = installed.getIn(where, true)
      if (before === undefined || (compose && where.join('.') === 'services.aira.image')) {
        if (String(before) !== String(item.value) || before === undefined) {
          installed.setIn(where, item.value)
          changed = true
        }
      } else if (compose && where.join('.') === 'services.aira.volumes' && isSeq(before) && isSeq(item.value)) {
        const mount = (node: unknown) =>
          isMap(node)
            ? node.get('target')
            : isScalar(node)
              ? String(node.value)
                  .replace(/:(?:ro|rw)$/, '')
                  .split(':')
                  .at(-1)
              : undefined
        const targets = new Set(before.items.map(mount))
        for (const entry of item.value.items)
          if (!targets.has(mount(entry))) {
            before.add(entry)
            changed = true
          }
      } else if (isMap(before)) merge(item.value, where)
    }
  }
  merge(defaults.contents, [])
  return changed ? installed.toString() : installText
}

/** The install files of step 10, in the order they are written. */
export const INSTALL_FILES = ['compose.yml', 'config.yml', '.env'] as const
export type InstallName = (typeof INSTALL_FILES)[number]

/** What each install file holds now and what the new version needs. Nothing is written. */
export async function nextFiles(
  installDir: string,
  selection: Record<string, string>,
  repoDir: string | undefined
): Promise<Record<InstallName, { before: string | undefined; after: string }>> {
  const repo = repoDir ?? resolve(fileURLToPath(new URL('../..', import.meta.url)))
  const now = async (name: InstallName) => readOptional(join(installDir, name))
  const yaml = async (name: InstallName, source: string, compose: boolean) => {
    const before = await now(name)
    const defaults = await readFile(join(repo, source), 'utf8')
    return { before, after: before === undefined ? defaults : applyHostConfigKeys(defaults, before, compose) }
  }
  const env = await now('.env')
  return {
    'compose.yml': await yaml('compose.yml', 'deploy/compose.yml', true),
    'config.yml': await yaml('config.yml', 'config.yml', false),
    '.env': { before: env, after: updateEnvContent(env ?? '', selection) }
  }
}
