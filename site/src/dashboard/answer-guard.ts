/** Orders the answers of one resource by when they were asked for: an answer older than one already applied does not
 *  count. `withdraw` forgets everything that is out, because its answers belong to a refused credential. */
export function createAnswerGuard() {
  let issued = 0
  let floor = 0
  return {
    read() {
      const id = ++issued
      return () => {
        if (id <= floor) return false
        floor = id
        return true
      }
    },
    withdraw() {
      floor = ++issued
    }
  }
}
