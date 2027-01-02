import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

test('the release build stamps both clients with the new core version', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'biscuit-release-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const core = 'packages/core/package.json'
  const gem = 'ruby/biscuit-ts-rails/lib/biscuit/version.rb'
  const django = 'python/biscuit-django/pyproject.toml'
  for (const path of [core, gem, django]) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    copyFileSync(new URL(`../${path}`, import.meta.url), join(cwd, path))
  }
  const read = path => readFileSync(join(cwd, path), 'utf8')
  const npm = JSON.parse(read(core))
  for (const version of [npm.version, '99.2.1']) {
    writeFileSync(join(cwd, core), JSON.stringify({ ...npm, version }))
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL('./prepack-native.mjs', import.meta.url))],
      { cwd },
    )
    assert.equal(read(gem).match(/VERSION = "(.+)"/)[1], version)
    assert.equal(read(django).match(/^version = "(.+)"/m)[1], version)
  }
})
