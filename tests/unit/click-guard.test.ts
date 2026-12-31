import { describe, expect, it } from 'vitest'
import { createClickGuard } from '../../site/src/dashboard/click-guard.js'

function page() {
  let time = 1000
  const guard = createClickGuard(() => time)
  return { guard, wait: (ms: number) => (time += ms) }
}
const at = (button: object, y: number, x = 10) => ({ button, x, y })
const [a, b, c] = [{ name: 'a' }, { name: 'b' }, { name: 'c' }]

describe('a pointer click on a row button', () => {
  it('counts on the first list, and after a move only once the button has stood for half a second', () => {
    const { guard, wait } = page()
    guard.measure([at(a, 100), at(b, 300)])
    expect(guard.allows(a, 1)).toBe(true)
    wait(5000)
    guard.measure([at(b, 100)])
    // The count of the click does not matter: a slow second click is a single one.
    for (const clicks of [1, 2]) expect(guard.allows(b, clicks)).toBe(false)
    wait(499)
    expect(guard.allows(b, 1)).toBe(false)
    wait(1)
    expect(guard.allows(b, 1)).toBe(true)
  })

  it('is not held back on a button that stayed in its place', () => {
    const { guard, wait } = page()
    guard.measure([at(a, 100)])
    wait(5000)
    guard.measure([at(a, 100.4), at(b, 300)])
    expect(guard.allows(a, 1)).toBe(true)
    expect(guard.allows(b, 1)).toBe(false)
    wait(100)
    // Measuring again starts nothing anew.
    guard.measure([at(a, 100.4), at(b, 300)])
    wait(49900)
    expect(guard.allows(b, 1)).toBe(true)
  })

  it('waits after a move to the side, and after one of the whole page', () => {
    const { guard, wait } = page()
    guard.measure([at(a, 100), at(b, 300)])
    guard.measure([at(a, 100, 60), at(b, 300)])
    expect([guard.allows(a, 1), guard.allows(b, 1)]).toEqual([false, true])
    wait(500)
    // A shorter page scrolls back: every button moves in the window by the same distance.
    guard.measure([at(a, 180, 60), at(b, 380)])
    expect([guard.allows(a, 1), guard.allows(b, 1)]).toEqual([false, false])
  })

  it('is not held back where the owner scrolled, and a scroll ends no wait', () => {
    const { guard, wait } = page()
    guard.measure([at(a, 100)])
    guard.scrolled([at(a, 40)])
    guard.measure([at(a, 40)])
    expect(guard.allows(a, 1)).toBe(true)
    guard.measure([at(a, 90)])
    guard.scrolled([at(a, 50)])
    wait(499)
    expect(guard.allows(a, 1)).toBe(false)
    wait(1)
    expect(guard.allows(a, 1)).toBe(true)
  })

  it('waits on the first button after an empty list, and on one that is not there', () => {
    const { guard } = page()
    guard.measure([], false)
    guard.measure([])
    guard.measure([at(a, 100)])
    expect(guard.allows(a, 1)).toBe(false)
    expect(guard.allows(c, 1)).toBe(false)
    const early = page()
    // Nothing was listed yet, so the first list is still to come.
    early.guard.measure([], false)
    early.guard.measure([at(a, 100)])
    expect(early.guard.allows(a, 1)).toBe(true)
  })

  it('never holds back the keyboard', () => {
    const { guard } = page()
    expect(guard.allows(c, 0)).toBe(true)
  })
})
