import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import type { RunFn } from './ops.js'

const EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

/** Its message is fixed text, fixed names or a command and its exit code. No other message is ever shown. */
export class SafeError extends Error {}

export function errorMessage(err: unknown): string {
  return err instanceof SafeError ? err.message : 'unexpected error'
}

/** Replaces a file through a new private temporary one. A planted file or link at its name fails the write. */
export async function writeAtomic(path: string, data: string | Buffer, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
  const file = await open(tmp, EXCLUSIVE, mode)
  try {
    try {
      await file.writeFile(data)
      await file.sync()
    } finally {
      await file.close()
    }
    await chmod(tmp, mode)
    await rename(tmp, path)
    await syncFolder(dirname(path))
  } finally {
    await rm(tmp, { force: true })
  }
}

/** Makes a rename or a removal in this folder survive a power loss. */
export async function syncFolder(path: string): Promise<void> {
  const folder = await open(path, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    await folder.sync()
  } finally {
    await folder.close()
  }
}

/** A path a deploy writes must be absent, or this user's own file or folder. A link is neither. */
export async function checkOwn(path: string, kind: 'file' | 'folder'): Promise<void> {
  const info = await lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined
    throw err
  })
  if (!info) return
  const right = kind === 'file' ? info.isFile() : info.isDirectory()
  if (info.uid !== process.getuid!() || !right)
    throw new SafeError(`${basename(path)} is a link, is not a ${kind} or has another owner`)
}

/** No folder between the root and the file may be a link or another user's: a write would land somewhere else. */
export async function checkParents(path: string, root: string): Promise<void> {
  for (let folder = dirname(path); folder.startsWith(root + sep); folder = dirname(folder))
    await checkOwn(folder, 'folder')
}

export async function checkInstall(installDir: string): Promise<void> {
  await checkOwn(installDir, 'folder')
  for (const name of [
    '.env',
    'compose.yml',
    'config.yml',
    'deploy-journal.json',
    'deploys.jsonl',
    'deploy.lock',
    'deploy-outcome.json'
  ])
    await checkOwn(join(installDir, name), 'file')
  await checkOwn(join(installDir, 'deploy-rehearsal'), 'folder')
}

/** Names a command without its arguments, which can hold paths and values. */
export function commandName(command: string, args: string[]): string {
  if (command === 'docker' && args[0] === 'compose') {
    let verb = 1
    while (args[verb]?.startsWith('-')) verb += 2
    return `docker compose ${args[verb] ?? ''}`.trim()
  }
  if (command === 'systemctl') return `systemctl ${args[1] ?? ''}`.trim()
  return command === 'docker' || command === 'git' ? `${command} ${args[0] ?? ''}`.trim() : command
}

/** A runner whose failures carry a command and an exit code, never what the command printed. */
export function quietRun(run: RunFn): RunFn {
  return async (command, args, env, options) => {
    const name = commandName(command, args)
    let result: Awaited<ReturnType<RunFn>>
    try {
      result = await run(command, args, env, options)
    } catch {
      throw new SafeError(`${name} could not run`)
    }
    if (result.code !== 0) throw new SafeError(`${name} failed (exit ${result.code})`)
    return { ...result, stderr: '' }
  }
}
