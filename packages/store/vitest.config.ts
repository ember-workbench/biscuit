import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Starts a throwaway PostgreSQL when BISCUIT_TEST_BACKEND asks for one.
    globalSetup: ['tests/support/global-setup.ts'],
    // PGlite starts a WASM Postgres for each file.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
