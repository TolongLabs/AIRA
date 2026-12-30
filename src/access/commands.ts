import type { AccessRuntime, LoadAnswer } from './context.js'
import { AccessError } from './managed.js'
import type { Command } from './wire.js'

// Activation's two steps as commands that the runtime collects and answers
// (docs/trd/access-requests.md#runtime-connection).

const DEADLINE_MS = 30_000

interface Waiting {
  command: Command
  settle(answer: unknown): void
  refuse(code: string): void
}

export type CommandChannel = ReturnType<typeof createCommandChannel>

export function createCommandChannel(deadlineMs = DEADLINE_MS) {
  // One entry for each activation, in the order they began. The gate holds one load at a time, so an activation
  // keeps its place from `load` to `open` and no other one gets between them.
  const activations = new Map<string, Waiting | null>()

  function ask<T>(command: Command): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        activations.delete(command.requestId)
        reject(new AccessError(409, 'activation_timeout'))
      }, deadlineMs)
      timer.unref()
      activations.set(command.requestId, {
        command,
        settle: (answer) => {
          clearTimeout(timer)
          resolve(answer as T)
        },
        refuse: (code) => {
          clearTimeout(timer)
          activations.delete(command.requestId)
          reject(new AccessError(409, code))
        }
      })
    })
  }

  const runtime: AccessRuntime = {
    load: ({ requestId, epoch, kind, address, lid }) =>
      ask<LoadAnswer>({ type: 'load', requestId, epoch, kind, address, lid } as Command),
    open: async ({ requestId, epoch, cutoff }) => {
      await ask({ type: 'open', requestId, epoch, cutoff })
      activations.delete(requestId)
      return true
    }
  }

  return {
    runtime,
    /** What the runtime is to do now: the step of the oldest activation that waits for it. */
    pending(): Command[] {
      for (const waiting of activations.values()) if (waiting) return [waiting.command]
      return []
    },
    /** True when a waiting step of exactly this epoch took the answer. */
    answer(answer: { type: 'loaded' | 'opened' | 'unverified'; requestId: string; epoch: number }): boolean {
      const waiting = activations.get(answer.requestId)
      const type = answer.type === 'opened' ? 'open' : 'load'
      if (waiting?.command.type !== type || waiting.command.epoch !== answer.epoch) return false
      if (answer.type === 'unverified') {
        waiting.refuse('membership_unverified')
        return true
      }
      activations.set(answer.requestId, null)
      waiting.settle(answer)
      return true
    }
  }
}
