// Release Kit runs this in each distribution build's disposable checkout.
import { readFileSync, writeFileSync } from 'node:fs'

const { version } = JSON.parse(readFileSync('packages/core/package.json', 'utf8'))
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Unsupported release version: ${version}`)

function stamp(path, pattern) {
  const source = readFileSync(path, 'utf8')
  if (!pattern.test(source)) throw new Error(`Missing version in ${path}`)
  writeFileSync(path, source.replace(pattern, `$1"${version}"`))
}

stamp('ruby/biscuit-ts-rails/lib/biscuit/version.rb', /^([ \t]*VERSION = )"[^"]+"$/m)
stamp('python/biscuit-django/pyproject.toml', /^(version = )"[^"]+"$/m)
