import { type ReactNode, useEffect, useRef, useState } from 'react'

/** The usual double-click interval. */
const SETTLE_MS = 500

/* Saving and applying are two steps, and applying can restart the core. So Apply takes only a press that began after
   it had stood usable for a while (docs/DESIGN.md#save-bar): not the second click or tap of a double click on the
   button that stood there before it, and not a key that is still held from Save. */
export function ApplyButton({
  blocked,
  onPress,
  children
}: {
  blocked: boolean
  onPress: () => void
  children: ReactNode
}) {
  const [ready, setReady] = useState(false)
  /** The press in hand began before the button was ready. */
  const early = useRef(false)
  useEffect(() => {
    setReady(false)
    if (blocked) return
    const timer = window.setTimeout(() => setReady(true), SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [blocked])
  return (
    <button
      type="button"
      data-primary
      disabled={blocked}
      // Not `disabled` while it settles: the keyboard can already reach it.
      aria-disabled={!blocked && !ready ? true : undefined}
      onPointerDown={() => {
        early.current = !ready
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        if (event.repeat) event.preventDefault()
        else early.current = !ready
      }}
      onClick={(event) => {
        // The click count is the system's, so a slow double click is one too.
        if (ready && !early.current && event.detail < 2) onPress()
        early.current = false
      }}
    >
      {children}
    </button>
  )
}
