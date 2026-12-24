// Tests of the CLI, in a temp folder, on a hand-made schema.
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { GENERATED_HEADER, generate, runCli } from '../src/index.js'

const schema = {
  openapi: '3.1.0',
  info: { title: 't', version: '1' },
  paths: {
    '/things': {
      get: { operationId: 'things/list', responses: { '200': { description: '' } } },
      post: { operationId: 'things/create', responses: { '201': { description: '' } } },
    },
    '/users': { get: { operationId: 'users/list', responses: { '200': { description: '' } } } },
  },
}

let dir: string
let log: string[]
let errors: string[]
const run = (...argv: string[]): Promise<number> =>
  runCli(argv, { cwd: dir, log: line => log.push(line), error: line => errors.push(line) })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'biscuit-codegen-cli-'))
  log = []
  errors = []
  writeFileSync(join(dir, 'schema.json'), JSON.stringify(schema))
  writeFileSync(
    join(dir, 'biscuit.codegen.json'),
    JSON.stringify({ connector: 'acme', source: { path: 'schema.json' }, out: 'generated' }),
  )
})

describe('biscuit-codegen', () => {
  it('writes the files of the config', async () => {
    expect(await run()).toBe(0)
    expect(readdirSync(join(dir, 'generated')).sort()).toEqual([
      'index.ts',
      'things.ts',
      'types.ts',
      'users.ts',
    ])
    expect(readFileSync(join(dir, 'generated/things.ts'), 'utf8')).toContain(
      'name: "acme.things.create"',
    )
    expect(log[0]).toBe('acme: 3 operations, 4 files, 4 changed (generated)')
  })

  it('passes --check when the files are current, and writes nothing', async () => {
    expect(await run('--check')).toBe(1)
    expect(existsSync(join(dir, 'generated'))).toBe(false)
    expect(errors).toContain('stale: generated/index.ts')
    await run()
    errors = []
    expect(await run('--check')).toBe(0)
    expect(errors).toEqual([])
  })

  it('fails --check when a file changed, or the schema changed', async () => {
    await run()
    writeFileSync(join(dir, 'generated/users.ts'), `${GENERATED_HEADER}\nexport const users = []\n`)
    expect(await run('--check')).toBe(1)
    expect(errors[0]).toBe('stale: generated/users.ts')
    await run()
    const changed = structuredClone(schema) as { paths: Record<string, unknown> }
    delete changed.paths['/users']
    writeFileSync(join(dir, 'schema.json'), JSON.stringify(changed))
    errors = []
    expect(await run('--check')).toBe(1)
    expect(errors).toContain('stale: generated/users.ts')
  })

  it('removes a generated file that is not in the output any more, and keeps other files', async () => {
    await run()
    writeFileSync(join(dir, 'generated/by-hand.ts'), 'export const mine = 1\n')
    const changed = structuredClone(schema) as { paths: Record<string, unknown> }
    delete changed.paths['/users']
    writeFileSync(join(dir, 'schema.json'), JSON.stringify(changed))
    expect(await run()).toBe(0)
    expect(readdirSync(join(dir, 'generated')).sort()).toEqual([
      'by-hand.ts',
      'index.ts',
      'things.ts',
      'types.ts',
    ])
  })

  it('reads an .mjs config with overrides, a list of connectors and a GraphQL source', async () => {
    writeFileSync(
      join(dir, 'schema.graphql'),
      'type Query { me: String } type Mutation { nameSet(name: String!): Boolean }',
    )
    writeFileSync(
      join(dir, 'custom.config.mjs'),
      `export default [
        { connector: 'acme', source: { path: 'schema.json' }, out: 'a',
          openapi: { exclude: ['users/*'], risk: op => (op.method === 'POST' ? 'public' : undefined) },
          emit: { types: false } },
        { connector: 'gq', source: { path: 'schema.graphql' }, out: 'b' },
      ]`,
    )
    expect(await run('--config', 'custom.config.mjs')).toBe(0)
    expect(readdirSync(join(dir, 'a')).sort()).toEqual(['index.ts', 'things.ts'])
    expect(readFileSync(join(dir, 'a/things.ts'), 'utf8')).toContain('risk: "public"')
    expect(readFileSync(join(dir, 'b/name.ts'), 'utf8')).toContain('name: "gq.name.set"')
    expect(log).toHaveLength(2)
  })

  it('reads a .ts config', async () => {
    writeFileSync(
      join(dir, 'biscuit.codegen.ts'),
      `const out: string = 'from-ts'\nexport default { connector: 'acme', source: { path: 'schema.json' }, out }\n`,
    )
    expect(await run()).toBe(0)
    expect(existsSync(join(dir, 'from-ts/index.ts'))).toBe(true)
  })

  it('fails when --config has no value, and does not run the default config', async () => {
    for (const argv of [['--config'], ['-c'], ['--check', '--config=']]) {
      errors = []
      expect(await run(...argv)).toBe(2)
      expect(errors[0]).toContain('--config needs a file')
    }
    expect(existsSync(join(dir, 'generated'))).toBe(false)
  })

  it('fails with a clear message for a bad argument, a missing config and a bad config', async () => {
    expect(await run('--nope')).toBe(2)
    expect(await run('--config', 'missing.json')).toBe(2)
    expect(errors.at(-1)).toContain('No config file at')
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ connector: 'x' }))
    expect(await run('--config', 'bad.json')).toBe(1)
    expect(errors.at(-1)).toContain('each config needs "connector", "source.path" and "out"')
    expect(await run('--help')).toBe(0)
  })
})

describe('generate', () => {
  it('returns the operations, the files and the warnings', () => {
    const result = generate({ connector: 'acme', source: { path: 'schema.json' }, out: 'x' }, dir)
    expect(result.operations).toHaveLength(3)
    expect(result.files.has('index.ts')).toBe(true)
    expect(result.warnings).toEqual([])
  })
})
