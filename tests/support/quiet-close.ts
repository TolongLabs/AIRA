import { chromium, firefox, webkit } from 'playwright'

/**
 * Closes a browser without errors from route handlers that are still running.
 *
 * A page can send one more request while its test ends. Its fake answer then fails on the closed browser, outside any
 * test, and Vitest fails the whole run although every test passed.
 */
for (const type of [chromium, firefox, webkit]) {
  const launch = type.launch.bind(type)
  type.launch = async (options) => {
    const browser = await launch(options)
    const close = browser.close.bind(browser)
    browser.close = async (reason) => {
      const owners = browser.contexts().flatMap((context) => [context, ...context.pages()])
      // One that is closing already has nothing left to stop.
      await Promise.all(owners.map((owner) => owner.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})))
      await close(reason)
    }
    return browser
  }
}
