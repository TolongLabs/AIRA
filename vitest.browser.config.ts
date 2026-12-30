import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    include: ['tests/browser/**/*.browser.ts'],
    setupFiles: ['tests/support/no-live-calls.ts', 'tests/support/quiet-close.ts'],
    testTimeout: 60000,
    // Animation checks sample real frames; a loaded CI runner can miss a frame once. A second miss still fails.
    retry: 1
  }
})
