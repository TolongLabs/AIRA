/** Orders the answers of one resource by when they were asked for: an answer older than one already applied does not
 *  count, and no read counts that started before the last write had settled. `withdraw` forgets every read that is out,
 *  because its answers belong to a refused credential. */
export function createAnswerGuard() {
  let issued = 0
  let floor = 0
  let writes = 0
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
      writes++
      return () => {
        writes--
        floor = ++issued
      }
    },
    withdraw() {
      floor = ++issued
    }
  }
}
