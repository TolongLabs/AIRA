import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./site/src', import.meta.url)) } },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts', 'site/tests/**/*.test.ts'],
    // Zero Live Calls: a request to any host but this machine fails the test that made it.
    setupFiles: ['tests/support/no-live-calls.ts'],
    // The slowest tests need 5 to 6 seconds on a busy CI machine, and the default is 5.
    testTimeout: 20_000
  }
})
