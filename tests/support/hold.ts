import type { ModelClient, ModelRequest } from '../../src/models/types.js'

/** Lets `free` calls through, then holds the next one until `release`. `entered` settles when it is held. */
export function holdAfter(inner: ModelClient & { requests: ModelRequest[] }, free: number) {
  let release = () => {}
  let enter = () => {}
  const held = new Promise<void>((done) => (release = done))
  const entered = new Promise<void>((done) => (enter = done))
  let calls = 0
  const model: ModelClient & { requests: ModelRequest[] } = {
    requests: inner.requests,
    async call(request, signal) {
      if (++calls > free) {
        enter()
        await held
      }
      return inner.call(request, signal)
    }
  }
  return { model, release: () => release(), entered }
}
