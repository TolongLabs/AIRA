/* A pointer click counts only on a button that has stood in its place on the screen for a while
   (docs/trd/access-requests.md#requests-page). Otherwise the second click of a double click, or one that a refresh
   overtook, would press whatever moved or appeared under the pointer. */

/** The usual double-click interval. */
export const SETTLE_MS = 500

/** A button and where it stands in the window, which is where the pointer finds it. */
export interface Placed {
  button: object
  x: number
  y: number
}

interface Place {
  x: number
  y: number
  since: number
}

export function createClickGuard(now: () => number = () => performance.now()) {
  let places = new Map<object, Place>()
  let first = true
  return {
    /** Every button as it stands now. A new or moved one starts to wait. Those of the first list replaced nothing. */
    measure(buttons: Iterable<Placed>, listed = true) {
      const at = now()
      const next = new Map<object, Place>()
      for (const { button, x, y } of buttons) {
        const known = places.get(button)
        const still = known && Math.abs(known.x - x) < 1 && Math.abs(known.y - y) < 1
        next.set(button, { x, y, since: still ? known.since : first ? Number.NEGATIVE_INFINITY : at })
      }
      places = next
      if (listed) first = false
    },
    /** The owner scrolled: the buttons stand elsewhere in the window, and nothing came under the pointer unseen. */
    scrolled(buttons: Iterable<Placed>) {
      for (const { button, x, y } of buttons) {
        const known = places.get(button)
        if (known) places.set(button, { x, y, since: known.since })
      }
    },
    /** A keyboard click has no count and follows the focus, not a place. */
    allows(button: object, clicks: number): boolean {
      return clicks === 0 || now() - (places.get(button)?.since ?? Number.POSITIVE_INFINITY) >= SETTLE_MS
    }
  }
}
