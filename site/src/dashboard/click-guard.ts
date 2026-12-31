/* A pointer click counts only on a button that has stood in its place for a while
   (docs/trd/access-requests.md#requests-page). Otherwise the second click of a double click, or one that a refresh
   overtook, would press whatever moved or appeared under the pointer. */

/** The usual double-click interval. */
export const SETTLE_MS = 500

interface Place {
  x: number
  y: number
  since: number
}

export function createClickGuard(now: () => number = () => performance.now()) {
  let places = new Map<object, Place>()
  let empty = true
  return {
    /** Every button as it stands now. A new or moved one starts to wait. The very first ones replaced nothing. */
    measure(buttons: Iterable<{ button: object; x: number; y: number }>) {
      const at = now()
      const next = new Map<object, Place>()
      for (const { button, x, y } of buttons) {
        const known = places.get(button)
        const still = known && Math.abs(known.x - x) < 1 && Math.abs(known.y - y) < 1
        next.set(button, { x, y, since: still ? known.since : empty ? Number.NEGATIVE_INFINITY : at })
      }
      places = next
      if (next.size) empty = false
    },
    /** The whole page moved under the pointer, as when a new focus scrolled it. */
    shifted() {
      const at = now()
      for (const place of places.values()) place.since = at
    },
    /** A keyboard click has no count and follows the focus, not a place. */
    allows(button: object, clicks: number): boolean {
      return clicks === 0 || now() - (places.get(button)?.since ?? Number.POSITIVE_INFINITY) >= SETTLE_MS
    }
  }
}
