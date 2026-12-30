/* The one outcome of a standalone sender-access write, whether the editor or a draft of the page sent it. */

export type AccessValue = 'all' | string[] | null
export type AccessResult = 'saved' | 'refused' | 'unconfirmed' | 'discarded'

export interface AccessOutcome {
  n: number
  value: AccessValue
  result: AccessResult
}

/** Numbers the writes of one chat's sender access, so that the editor hears the newest one only. */
export function accessOutcomes(publish: (outcome: AccessOutcome) => void) {
  let sent = 0
  let told = 0
  const tell = (n: number, value: AccessValue, result: AccessResult) => {
    if (n < told) return
    told = n
    publish({ n, value, result })
  }
  return {
    /** A write of `value` is sent; the returned function reports how it ended. */
    begin(value: AccessValue) {
      const n = ++sent
      return (result: AccessResult) => tell(n, value, result)
    },
    discard: () => tell(++sent, null, 'discarded')
  }
}

const NOTICES = {
  refused: 'The core refused it. Your draft is kept: compare, edit, and confirm again, or cancel.',
  unconfirmed:
    'The save result is not confirmed. Your draft is kept: check who may write above, then confirm again or cancel.'
}

/** What the editor shows after a write of its draft, or after the draft is discarded. */
export function editorAfter({ result }: AccessOutcome) {
  const open = result === 'refused' || result === 'unconfirmed'
  return { editing: open, reviewing: open, notice: open ? NOTICES[result] : null }
}
