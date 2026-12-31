import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

// WarpDrive reads its build flags through `@embroider/macros`. The babel of an Ember app
// compiles these calls away. Vitest has no such step, so the tests use a stand-in. It is the
// same set-up as the tests of `@millwork-ts/warp-drive`.
export default defineConfig({
  resolve: {
    alias: {
      '@embroider/macros': fileURLToPath(new URL('tests/embroider-macros.ts', import.meta.url)),
      // `@warp-drive/core` imports `deprecate` from Ember. The package has no ember-source.
      '@ember/debug': fileURLToPath(new URL('tests/ember-debug.ts', import.meta.url)),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    server: { deps: { inline: [/@warp-drive/, /@millwork-ts/] } },
  },
})
