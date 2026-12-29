import { defineConfig } from 'vitest/config'

// Live acceptance is opt-in. The model gateway must run on loopback.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/uat/**/*.uat.ts'],
    setupFiles: ['tests/support/no-live-calls.ts'],
    testTimeout: 120_000,
    fileParallelism: false
  }
})
