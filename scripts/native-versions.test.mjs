// The gem and the Python package release with the npm packages, from the same tag. PyPI and
// RubyGems never take a version number again, so a wrong number is permanent.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const GEM = 'ruby/biscuit-ts-rails'
const PYTHON = 'python/biscuit-django'
const NATIVE_FILES = [
  `${GEM}/lib/biscuit/version.rb`,
  `${GEM}/Gemfile.lock`,
  `${PYTHON}/pyproject.toml`,
  `${PYTHON}/uv.lock`,
]

const read = (path, root = ROOT) => readFileSync(join(root, path), 'utf8')
const npmVersion = root => JSON.parse(read('packages/core/package.json', root)).version

const gemVersion = root => read(`${GEM}/lib/biscuit/version.rb`, root).match(/VERSION = "(.+)"/)[1]
// The lockfile has the gem two times: in PATH and in CHECKSUMS.
const gemLockVersions = root =>
  [...read(`${GEM}/Gemfile.lock`, root).matchAll(/^ +biscuit-ts-rails \((.+?)\)/gm)].map(m => m[1])

const pythonVersion = root => read(`${PYTHON}/pyproject.toml`, root).match(/^version = "(.+)"/m)[1]
const pythonLockVersion = root =>
  read(`${PYTHON}/uv.lock`, root).match(/^name = "biscuit-django"\nversion = "(.+)"/m)[1]

test('the gem has the version of the npm packages', () => {
  assert.equal(gemVersion(ROOT), npmVersion(ROOT))
})

test('the Python package has the version of the npm packages', () => {
  assert.equal(pythonVersion(ROOT), npmVersion(ROOT))
})

test('the lockfiles have the version of the npm packages', () => {
  const npm = npmVersion(ROOT)
  assert.deepEqual(gemLockVersions(ROOT), [npm, npm])
  assert.equal(pythonLockVersion(ROOT), npm)
})

test('the version job runs scripts/changeset.mjs', () => {
  assert.match(read('.github/workflows/release.yml'), /version-script: pnpm changeset version$/m)
  // pnpm runs a script of package.json before a bin with the same name.
  assert.equal(JSON.parse(read('package.json')).scripts.changeset, 'node scripts/changeset.mjs')
})

/** A small workspace with one npm package, one changeset, and the files of the gem and of Python. */
function workspace(t, { version, config = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'biscuit-version-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = {
    'package.json': JSON.stringify({ name: 'workspace', private: true }),
    'pnpm-workspace.yaml': "packages: ['packages/*']\n",
    'packages/core/package.json': JSON.stringify({ name: '@biscuit-ts/core', version }),
    '.changeset/config.json': JSON.stringify({ changelog: false, baseBranch: 'main' }),
    '.changeset/one.md': "---\n'@biscuit-ts/core': minor\n---\n\nA change.\n",
    ...config,
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  for (const path of NATIVE_FILES) cpSync(join(ROOT, path), join(root, path))
  return root
}

const versionStep = root =>
  spawnSync(process.execPath, [join(ROOT, 'scripts/changeset.mjs'), 'version'], {
    cwd: root,
    encoding: 'utf8',
  })

const changedLines = (path, root) => {
  const before = read(path).split('\n')
  const after = read(path, root).split('\n')
  assert.equal(after.length, before.length, path)
  return after.filter((line, index) => line !== before[index]).length
}

test('the version step sets the gem, the Python package and their lockfiles', t => {
  const root = workspace(t, { version: '90.1.0' })
  const { status, stderr } = versionStep(root)
  assert.equal(status, 0, stderr)
  assert.equal(npmVersion(root), '90.2.0')
  assert.equal(gemVersion(root), '90.2.0')
  assert.deepEqual(gemLockVersions(root), ['90.2.0', '90.2.0'])
  assert.equal(pythonVersion(root), '90.2.0')
  assert.equal(pythonLockVersion(root), '90.2.0')
  // No version of a dependency changes.
  assert.deepEqual(
    NATIVE_FILES.map(path => changedLines(path, root)),
    [1, 2, 1, 1],
  )
})

test('the version step refuses a prerelease', t => {
  const pre = { mode: 'pre', tag: 'beta', initialVersions: {}, changesets: [] }
  const root = workspace(t, {
    version: '90.1.0',
    config: { '.changeset/pre.json': JSON.stringify(pre) },
  })
  const { status, stderr } = versionStep(root)
  assert.notEqual(status, 0)
  assert.match(stderr, /90\.2\.0-beta\.0 is a prerelease/)
  assert.equal(gemVersion(root), npmVersion(ROOT))
})
