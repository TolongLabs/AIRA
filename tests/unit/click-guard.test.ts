import { describe, expect, it } from 'vitest'
import { createClickGuard, type Placed, type View } from '../../site/src/dashboard/click-guard.js'

function page() {
  let time = 1000
  const guard = createClickGuard(() => time)
  let view: View = { left: 0, top: 0, limits: '800', listed: true }
  return {
    guard,
    wait: (ms: number) => (time += ms),
    look(buttons: Placed[], change: Partial<View> = {}) {
      view = { ...view, jumped: false, ...change }
      guard.look(buttons, view)
    }
  }
}
const at = (button: object, y: number, x = 10) => ({ button, x, y })
const [a, b, c] = [{ name: 'a' }, { name: 'b' }, { name: 'c' }]

describe('a pointer click on a row button', () => {
  it('counts on the first list, and after a move only once the button has stood for half a second', () => {
    const { guard, wait, look } = page()
    look([at(a, 100), at(b, 300)])
    expect(guard.allows(a, 1)).toBe(true)
    wait(5000)
    look([at(b, 100)])
    // The count of the click does not matter: a slow second click is a single one.
    for (const clicks of [1, 2]) expect(guard.allows(b, clicks)).toBe(false)
    wait(499)
    expect(guard.allows(b, 1)).toBe(false)
    wait(1)
    expect(guard.allows(b, 1)).toBe(true)
  })

  it('is not held back on a button that stayed in its place', () => {
    const { guard, wait, look } = page()
    look([at(a, 100)])
    wait(5000)
    look([at(a, 100.4), at(b, 300)])
    expect(guard.allows(a, 1)).toBe(true)
    expect(guard.allows(b, 1)).toBe(false)
    wait(100)
    // Looking again starts nothing anew.
    look([at(a, 100.4), at(b, 300)])
    wait(400)
    expect(guard.allows(b, 1)).toBe(true)
  })

  it('waits after a move to the side', () => {
    const { guard, look } = page()
    look([at(a, 100), at(b, 300)])
    look([at(a, 100, 60), at(b, 300)])
    expect([guard.allows(a, 1), guard.allows(b, 1)]).toEqual([false, true])
  })

  it('waits where a shorter page scrolled itself back, before and after the scroll event', () => {
    const { guard, wait, look } = page()
    look([at(a, 100), at(b, 460)], { top: 800 })
    wait(5000)
    // The page can scroll 360 less, so the upper button stands where the lower one stood.
    look([at(a, 460)], { top: 440, limits: '440' })
    wait(80)
    expect(guard.allows(a, 1)).toBe(false)
    look([at(a, 460)])
    expect(guard.allows(a, 1)).toBe(false)
    wait(419)
    expect(guard.allows(a, 1)).toBe(false)
    wait(1)
    expect(guard.allows(a, 1)).toBe(true)
  })

  it('stays usable where the page grew above it and the browser held its place', () => {
    const { guard, look } = page()
    look([at(a, 100)], { top: 200 })
    look([at(a, 100)], { top: 350, limits: '950' })
    expect(guard.allows(a, 1)).toBe(true)
  })

  it('is not held back where the owner scrolled, whether a render or the scroll event looks first', () => {
    const { guard, wait, look } = page()
    look([at(a, 100, 50)])
    look([at(a, 40, 20)], { top: 60, left: 30 })
    expect(guard.allows(a, 1)).toBe(true)
    look([at(a, 40, 20)])
    expect(guard.allows(a, 1)).toBe(true)
    // A scroll ends no wait either.
    look([at(a, 90, 20)])
    look([at(a, 50, 20)], { top: 100 })
    wait(499)
    expect(guard.allows(a, 1)).toBe(false)
    wait(1)
    expect(guard.allows(a, 1)).toBe(true)
  })

  it('waits where the page scrolled itself to a focused heading', () => {
    const { guard, look } = page()
    look([at(a, 100)])
    look([at(a, 40)], { top: 60, jumped: true })
    expect(guard.allows(a, 1)).toBe(false)
  })

  it('waits on the first button after an empty list, and on one that is not there', () => {
    const { guard, look } = page()
    look([], { listed: false })
    look([], { listed: true })
    look([at(a, 100)])
    expect(guard.allows(a, 1)).toBe(false)
    expect(guard.allows(c, 1)).toBe(false)
    const early = page()
    // Nothing was listed yet, so the first list is still to come.
    early.look([], { listed: false })
    early.look([at(a, 100)], { listed: true })
    expect(early.guard.allows(a, 1)).toBe(true)
  })

  it('never holds back the keyboard', () => {
    expect(page().guard.allows(c, 0)).toBe(true)
  })
})
