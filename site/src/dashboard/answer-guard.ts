/** Orders answers: a readback counts only while nothing newer, and no write, has been applied. */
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
    }
  }
}
