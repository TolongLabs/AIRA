import { describe, expect, it } from 'vitest'
import { createClickGuard, SETTLE_MS } from '../../site/src/dashboard/click-guard.js'

function page() {
  let time = 1000
  const guard = createClickGuard(() => time)
  return { guard, wait: (ms: number) => (time += ms) }
}
const at = (button: object, y: number) => ({ button, x: 10, y })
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
    wait(SETTLE_MS - 1)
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
    wait(SETTLE_MS - 100)
    expect(guard.allows(b, 1)).toBe(true)
  })

  it('waits on every button when the page itself moved, and on one that is not there', () => {
    const { guard } = page()
    guard.measure([at(a, 100)])
    guard.shifted()
    expect(guard.allows(a, 1)).toBe(false)
    expect(guard.allows(c, 1)).toBe(false)
  })

  it('never holds back the keyboard', () => {
    const { guard } = page()
    expect(guard.allows(c, 0)).toBe(true)
  })
})
