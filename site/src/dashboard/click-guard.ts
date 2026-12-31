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

export interface View {
  /** How far everything around the buttons is scrolled, and how far it could be. */
  left: number
  top: number
  limits: string
  /** The page moved itself, as when it focused something out of sight. */
  jumped?: boolean
  /** The list has been drawn, also an empty one. */
  listed: boolean
}

interface Place {
  x: number
  y: number
  since: number
}

export function createClickGuard(now: () => number = () => performance.now()) {
  let places = new Map<object, Place>()
  let first = true
  let last: View | undefined
  return {
    /**
     * Every button as it stands now. A new or moved one starts to wait. A scroll by the owner is no move: it leaves the
     * scroll limits as they are, while a layout that got shorter or longer changes them, also where it scrolls the page
     * back. Those of the first list replaced nothing.
     */
    look(buttons: Iterable<Placed>, view: View) {
      const at = now()
      const own = last !== undefined && !view.jumped && last.limits === view.limits
      const [dx, dy] = own ? [view.left - last!.left, view.top - last!.top] : [0, 0]
      const next = new Map<object, Place>()
      for (const { button, x, y } of buttons) {
        const known = places.get(button)
        const still = known && Math.abs(known.x - dx - x) < 1 && Math.abs(known.y - dy - y) < 1
        next.set(button, { x, y, since: still ? known.since : first ? Number.NEGATIVE_INFINITY : at })
      }
      places = next
      last = view
      if (view.listed) first = false
    },
    /** A keyboard click has no count and follows the focus, not a place. */
    allows(button: object, clicks: number): boolean {
      return clicks === 0 || now() - (places.get(button)?.since ?? Number.POSITIVE_INFINITY) >= SETTLE_MS
    }
  }
}
