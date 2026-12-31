import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react'
import { Spinner } from '@/components/ui'
import './floating-bar.css'

/* The bar of what is not yet saved or applied (docs/DESIGN.md#save-bar). It stays mounted while nothing is pending,
   so that its status is announced when something is. Its parent element is the page that it must not cover. */
export function SaveBar({
  open,
  title,
  detail,
  busy,
  children
}: {
  open: boolean
  title: string
  detail?: ReactNode
  busy?: boolean
  /** The actions of this state. */
  children?: ReactNode
}) {
  const bar = useRef<HTMLDivElement>(null)
  /** The keyboard was last on the bar. */
  const held = useRef(false)

  useEffect(() => {
    const follow = (event: Event) => {
      held.current = bar.current?.contains(event.target as Node) === true
    }
    document.addEventListener('focusin', follow)
    document.addEventListener('pointerdown', follow)
    return () => {
      document.removeEventListener('focusin', follow)
      document.removeEventListener('pointerdown', follow)
    }
  }, [])

  // A pressed button leaves or is disabled with its state. The keyboard stays on the bar, or goes to the page.
  useLayoutEffect(() => {
    const focused = document.activeElement
    if (!held.current || (focused && focused !== document.body && !focused.matches(':disabled'))) return
    const target = open ? bar.current : bar.current?.parentElement?.querySelector<HTMLElement>('h2')
    if (!target) return
    target.tabIndex = -1
    target.focus({ preventScroll: true })
  })

  useLayoutEffect(() => {
    const node = bar.current
    const page = node?.parentElement
    if (!open || !node || !page) return
    const root = document.documentElement
    function room() {
      // The bar, the space beneath it and as much again above it. A toast stands clear by the same room.
      root.style.setProperty('--save-bar-room', `${node!.offsetHeight + 32}px`)
      page!.dataset.saveBar = 'open'
      const field = document.activeElement
      if (!field || node!.contains(field) || !page!.contains(field)) return
      if (field.getBoundingClientRect().bottom > node!.getBoundingClientRect().top)
        field.scrollIntoView({ block: 'nearest' })
    }
    room()
    const sized = new ResizeObserver(room)
    sized.observe(node)
    // An on-screen keyboard that shrinks the window moves the bar over the field in hand.
    window.addEventListener('resize', room)
    return () => {
      sized.disconnect()
      window.removeEventListener('resize', room)
      delete page.dataset.saveBar
      root.style.removeProperty('--save-bar-room')
    }
  }, [open])

  return (
    <div
      ref={bar}
      className="floating-bar save-bar"
      data-open={open}
      role={open ? 'group' : undefined}
      aria-label={open ? 'Pending changes' : undefined}
    >
      <p role="status">
        {open && (
          <>
            {busy && <Spinner />}
            <strong>{title}</strong>
            {detail && <span>{detail}</span>}
          </>
        )}
      </p>
      {open && children}
    </div>
  )
}
