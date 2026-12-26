// The `changeset` script of package.json: the changesets CLI, with one more step after `version`.
// The version job of release.yml runs `pnpm changeset version`, so it runs this file too.
//
// Changesets sets the version of the npm packages only. The gem and the Python package release
// from the same tag, so they get the same version here, and so do their lockfiles.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Each file that has the version, and where. The lockfile of the gem has it two times. */
const NATIVE_VERSIONS = [
  ['ruby/biscuit-ts-rails/lib/biscuit/version.rb', /(?<=VERSION = ")[^"]+/],
  ['ruby/biscuit-ts-rails/Gemfile.lock', /(?<=^ +biscuit-ts-rails \()[^)]+/gm],
  ['python/biscuit-django/pyproject.toml', /(?<=^version = ")[^"]+/m],
  ['python/biscuit-django/uv.lock', /(?<=^name = "biscuit-django"\nversion = ")[^"]+/m],
]

function setNativeVersions() {
  // Each npm package has the same version: `fixed` in .changeset/config.json.
  const { version } = JSON.parse(readFileSync('packages/core/package.json', 'utf8'))
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(
      `${version} is a prerelease. RubyGems and PyPI write a prerelease in a different way: ` +
        'set the version of the gem and the Python package by hand.',
    )
  }
  for (const [file, pattern] of NATIVE_VERSIONS) {
    const text = readFileSync(file, 'utf8')
    if (text.search(pattern) === -1) throw new Error(`${file} has no version to set`)
    writeFileSync(file, text.replace(pattern, version))
  }
  console.log(`The gem and the Python package have version ${version}.`)
}

const args = process.argv.slice(2)
const cli = fileURLToPath(import.meta.resolve('@changesets/cli/bin.js'))
const { status } = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit' })
process.exitCode = status ?? 1
if (status === 0 && args[0] === 'version') setNativeVersions()
