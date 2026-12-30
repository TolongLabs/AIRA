/** Orders answers: a readback counts only while nothing newer, and no write, has been applied. `withdraw` forgets
 *  every read and write that is out: their answers belong to a refused credential. With `readsDuringWrites` a read that
 *  started after the write counts while the write is out, so that a write that hangs hides nothing. */
export function createAnswerGuard({ readsDuringWrites = false } = {}) {
  let issued = 0
  let floor = 0
  let writes = 0
  let epoch = 0
  let applied = 0
  return {
    read() {
      const id = ++issued
      return () => {
        if ((writes && !readsDuringWrites) || id <= floor) return false
        floor = id
        applied++
        return true
      }
    },
    write() {
      const started = epoch
      const before = applied
      writes++
      if (readsDuringWrites) floor = ++issued
      /** Whether nothing newer was applied since: only then is the answer of the write the latest word. */
      return () => {
        if (started !== epoch) return false
        writes--
        floor = ++issued
        return applied === before
      }
    },
    withdraw() {
      epoch++
      writes = 0
      floor = ++issued
    }
  }
}
