import { existsSync, readdirSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

// One run covers every package's unit tests. The tests of packages/cli use node:test: the root
// `test` script runs them with `node --test`.
const projects = readdirSync('packages')
  .map(dir => `packages/${dir}`)
  .filter(dir => existsSync(`${dir}/package.json`) && dir !== 'packages/cli')

export default defineConfig({
  test: { projects },
})
