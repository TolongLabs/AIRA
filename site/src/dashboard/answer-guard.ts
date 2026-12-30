/** Orders answers: a readback counts only while nothing newer, and no write, has been applied. `withdraw` forgets
 *  every read and write that is out: their answers belong to a refused credential. */
export function createAnswerGuard() {
  let issued = 0
  let floor = 0
  let writes = 0
  let epoch = 0
  return {
    read() {
      const id = ++issued
      return () => {
        if (writes || id <= floor) return false
        floor = id
        return true
      }
    },
    write() {
      const started = epoch
      writes++
      return () => {
        if (started !== epoch) return
        writes--
        floor = ++issued
      }
    },
    withdraw() {
      epoch++
      writes = 0
      floor = ++issued
    }
  }
}
