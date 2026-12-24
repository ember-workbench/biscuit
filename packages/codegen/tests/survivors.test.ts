// Tests that a mutation run asked for: each one stops a change that no other test saw.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OperationManifest } from '@biscuit-ts/core'
import { describe, expect, it, vi } from 'vitest'
import {
  defaultRisk,
  emitManifest,
  readGraphql,
  readOpenApi,
  restName,
  runCli,
  type RestSourceOperation,
} from '../src/index.js'

type Doc = Record<string, unknown>

describe('the CLI', () => {
  it('refuses a config with one key that is absent, and says why it fails', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'biscuit-codegen-survivors-'))
    const file = join(cwd, 'biscuit.codegen.json')
    const good = { connector: 'acme', source: { path: 'api.json' }, out: 'out' }
    writeFileSync(join(cwd, 'api.json'), JSON.stringify({ paths: { '/a': { get: {} } } }))
    for (const change of [{ connector: 5 }, { source: {} }, { source: undefined }, { out: null }]) {
      writeFileSync(file, JSON.stringify([good, { ...good, ...change }]))
      const error = vi.fn()
      expect(await runCli([], { cwd, error }), JSON.stringify(change)).toBe(1)
      expect(error.mock.calls).toEqual([
        [`${file}: each config needs "connector", "source.path" and "out".`],
      ])
    }
    writeFileSync(file, JSON.stringify(good))
    const error = vi.fn()
    const log = vi.fn()
    expect(await runCli(['--check'], { cwd, error, log })).toBe(1)
    expect(error).toHaveBeenLastCalledWith('3 generated file(s) are stale. Run biscuit-codegen.')
    expect(log).not.toHaveBeenCalled()
    expect(await runCli(['--odd'], { cwd, error })).toBe(2)
    expect(String(error.mock.lastCall)).toMatch(/^Unknown argument: --odd\nUsage/)
  })
})

describe('emitManifest', () => {
  const operation = (name: string, output?: Doc): OperationManifest =>
    ({ kind: 'rest', name, input: { type: 'object' }, output }) as unknown as OperationManifest
  const shared = { $ref: '#/$defs/A', $defs: { A: { type: 'string' } } }
  const bytes = JSON.stringify(shared.$defs.A).length

  it('imports the shared definitions only where a schema needs them', () => {
    const files = emitManifest([operation('a.one.x', shared), operation('a.two.x')], {
      defs: 'shared',
      importExtension: '',
    })
    expect(files.get('one.ts')).toContain("import { defs } from './defs'\n")
    expect(files.get('two.ts')).not.toContain('import { defs }')
    expect(files.get('two.ts')).not.toContain('output')
    expect(files.get('index.ts')).toContain("import { one } from './one'\n")
    expect(files.get('index.ts')).not.toContain('./types')
    expect(emitManifest([operation('a.b')], { types: true }).get('index.ts')).toContain(
      "export type * from './types.js'",
    )
  })

  it('shares when the inline definitions are over the limit, not at it', () => {
    const list = [operation('a.b.one', shared), operation('a.b.two', shared)]
    const has = (options: object): boolean => emitManifest(list, options).has('defs.ts')
    expect(has({ sharedAbove: bytes * 2 })).toBe(false)
    expect(has({ sharedAbove: bytes * 2 - 1 })).toBe(true)
    expect(has({})).toBe(false)
    expect(has({ defs: 'inline', sharedAbove: 0 })).toBe(false)
    expect(emitManifest([operation('a.b')], { defs: 'shared' }).has('defs.ts')).toBe(false)
  })
})

describe('the readers', () => {
  it('give the texts of the schema to the overrides', () => {
    const seen: Doc[] = []
    const name = (source: object): undefined => void seen.push({ ...source })
    const text = { summary: 'Sum.', description: 'Desc.', operationId: 'a/b' }
    readOpenApi({ paths: { '/a': { get: text, put: {} } } }, { connector: 'x', name })
    readGraphql('type Query { "Doc." a: Int b: Int }', { connector: 'x', name })
    expect(seen[0]).toMatchObject(text)
    expect(seen[2]).toMatchObject({ description: 'Doc.' })
    for (const [index, keys] of [
      [1, ['operationId', 'summary', 'description']],
      [3, ['description']],
    ] as const) {
      for (const key of keys) expect(seen[index]).not.toHaveProperty(key)
    }
  })

  it('need both `after` and `first` for the pages of a connection', () => {
    const read = (args: string): unknown =>
      readGraphql(
        `type Query { a(${args}): AConnection } type AConnection { nodes: [Int] pageInfo: P }
         type P { endCursor: String }`,
        { connector: 'x' },
      )[0]!.pagination
    expect(read('after: String')).toBeUndefined()
    expect(read('first: Int')).toBeUndefined()
    expect(read('after: String, first: Int')).toMatchObject({ itemsPath: 'nodes' })
  })

  it('leave the version of the path out of a name, and read the risk from the id', () => {
    const at = { method: 'POST', path: '/v2/users/{id}', tags: [] } as const
    expect(restName('x', at)).toBe('x.users.createUsersById')
    const source = { kind: 'rest', method: 'POST', defaultName: 'x.a.b' } as RestSourceOperation
    expect(defaultRisk({ ...source, operationId: 'a/delete-all' })).toBe('destructive')
    expect(defaultRisk(source)).toBe('write')
  })
})
