// Tests of the small branches of the readers and the writers. Each schema is hand-made.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OperationManifest, RestOperation } from '@biscuit-ts/core'
import { describe, expect, it, vi } from 'vitest'
import {
  defineConfig,
  emitManifest,
  emitTypes,
  generate,
  readGraphql,
  readOpenApi,
  restName,
  runCli,
  type GraphqlOptions,
  type OpenApiOptions,
} from '../src/index.js'
import { nullable } from '../src/schema.js'
import { pointerGet } from '../src/util.js'

type Doc = Record<string, unknown>

const json = (schema: unknown): Doc => ({ 'application/json': { schema } })

/** The action of `POST /things` with these keys. */
function post(
  operation: Doc,
  root: Doc = {},
  options: Partial<OpenApiOptions> = {},
): RestOperation {
  const paths = { '/things': { post: operation } }
  const [first] = readOpenApi(
    { openapi: '3.1.0', paths, ...root },
    { connector: 'acme', ...options },
  )
  if (!first) throw new Error('no operation')
  return first
}

const bodyOf = (schema: unknown, extra: Doc = {}): RestOperation =>
  post({ requestBody: { required: true, content: json(schema), ...extra } })

/** The output schema that the reader makes of `schema`. */
const converted = (schema: unknown, root: Doc = {}): unknown =>
  post({ responses: { '200': { content: json(schema) } } }, root).output

const EMPTY = { type: 'object', properties: {} }

describe('OpenAPI parameters', () => {
  const inputOf = (parameters: unknown[], root: Doc = {}): Doc =>
    post({ parameters }, root).input as Doc

  it('ignores an entry with no name, with no location, or in a cookie', () => {
    expect(
      inputOf([{ in: 'query' }, { name: 'a' }, { name: 'b', in: 'cookie' }, 'text', null]),
    ).toEqual(EMPTY)
  })

  it('takes the schema from content, and an empty schema when there is none', () => {
    const { properties } = inputOf([
      { name: 'a', in: 'query', content: json({ type: 'integer' }) },
      { name: 'b', in: 'query', content: { 'application/json': 'text' } },
      { name: 'c', in: 'query' },
    ])
    expect(properties).toEqual({ a: { type: 'integer' }, b: {}, c: {} })
  })

  it('copies the description and deprecated, but keeps the description of the schema', () => {
    const { properties } = inputOf([
      { name: 'a', in: 'query', deprecated: true, description: 'Of the parameter.' },
      { name: 'b', in: 'query', description: 'No.', schema: { description: 'Of the schema.' } },
      { name: 'c', in: 'query', deprecated: 'yes', description: '' },
    ])
    expect(properties).toEqual({
      a: { description: 'Of the parameter.', deprecated: true },
      b: { description: 'Of the schema.' },
      c: {},
    })
  })

  it('asks the omitParams function, and reads an operation with no tags or text', () => {
    const omitted: string[] = []
    const op = post(
      {
        tags: 'none',
        summary: '',
        description: 5,
        parameters: [
          { name: 'a', in: 'query' },
          { name: 'b', in: 'header' },
        ],
      },
      {},
      {
        omitParams: (param, source) => {
          omitted.push(`${source.operation} ${param.in}:${param.name}`)
          return param.name === 'b'
        },
      },
    )
    expect(omitted).toEqual(['POST /things query:a', 'POST /things header:b'])
    expect(op.params).toEqual({ a: 'query' })
    expect([op.name, op.title, op.description]).toEqual([
      'acme.things.createThings',
      'Create things',
      'POST /things',
    ])
  })
})

describe('a summary or a description of spaces only', () => {
  it('counts as no text', () => {
    const op = post({ operationId: 'things/make', summary: ' ', description: '\n' })
    expect([op.title, op.description]).toEqual(['Make', 'POST /things'])
  })
})

describe('OpenAPI bodies', () => {
  it('has no body when the request says nothing about it', () => {
    for (const requestBody of [{}, { content: {} }, { content: { 'application/json': {} } }]) {
      expect(post({ requestBody }).input).toEqual(EMPTY)
    }
    expect(post({ requestBody: { content: { 'application/json': 'text' } } }).input).toEqual(EMPTY)
  })

  it('takes JSON before form, and form before multipart', () => {
    const schema = { type: 'object', properties: { a: {} } }
    const encodingOf = (...types: string[]): unknown =>
      post({
        requestBody: { content: Object.fromEntries(types.map(type => [type, { schema }])) },
      }).encoding
    const form = 'application/x-www-form-urlencoded'
    expect(encodingOf('multipart/form-data', form, 'application/ld+json')).toBeUndefined()
    expect(encodingOf('text/plain', 'multipart/form-data', form)).toBe('form')
    expect(encodingOf('text/plain', 'multipart/form-data')).toBe('multipart')
  })

  it('gives the description of the body to a body that stays whole', () => {
    const list = { type: 'array', items: {} }
    expect(bodyOf(list, { description: 'The rows.' }).input['properties']).toEqual({
      body: { ...list, description: 'The rows.' },
    })
    const own = { ...list, description: 'Own.' }
    expect(bodyOf(own, { description: 'The rows.' }).input['properties']).toEqual({ body: own })
    expect(bodyOf(list, { required: false }).input['required']).toBeUndefined()
  })

  it('uses a last key when the three usual keys are taken', () => {
    const op = post({
      parameters: ['body', 'requestBody', '_body'].map(name => ({ name, in: 'query' })),
      requestBody: { content: json({ type: 'string' }) },
    })
    expect(op.bodyKey).toBe('__body')
  })

  it('keeps additionalProperties, as a value and as a schema', () => {
    const shape = { type: 'object', properties: { a: {} } }
    expect(bodyOf({ ...shape, additionalProperties: false }).input['additionalProperties']).toBe(
      false,
    )
    expect(
      bodyOf({ ...shape, additionalProperties: { type: 'string', example: 'x' } }).input[
        'additionalProperties'
      ],
    ).toEqual({ type: 'string' })
  })

  it('keeps a body whole when its shape changes meaning at the top level', () => {
    const properties = { a: { type: 'string' } }
    for (const schema of [
      { type: 'array', properties },
      { type: 'object', properties: {} },
      { properties, minProperties: 1 },
      { properties, anyOf: 'text' },
      { properties, oneOf: [{ required: ['a'], type: 'object' }] },
      { properties, oneOf: [{ required: ['a'], additionalProperties: false }] },
      { properties, oneOf: ['text'] },
    ]) {
      expect(bodyOf(schema).bodyKey, JSON.stringify(schema)).toBe('body')
    }
    expect(bodyOf({ properties, 'x-note': 1, oneOf: [{ required: ['a'] }] }).params).toEqual({
      a: 'body',
    })
  })

  it('keeps a body whole when an option names a parameter', () => {
    const op = post({
      parameters: [{ name: 'id', in: 'query' }],
      requestBody: {
        content: json({ properties: { a: {} }, anyOf: [{ properties: { id: {} } }] }),
      },
    })
    expect(op.bodyKey).toBe('body')
  })
})

describe('Swagger 2', () => {
  const swagger = (operation: Doc, root: Doc = {}): RestOperation =>
    post(operation, { openapi: undefined, swagger: '2.0', ...root })

  it('gives a body parameter with no schema an empty schema, and its description', () => {
    const op = swagger({ parameters: [{ name: 'x', in: 'body', description: 'The row.' }] })
    expect(op.input).toEqual({ type: 'object', properties: { body: { description: 'The row.' } } })
    expect(op.encoding).toBeUndefined()
  })

  it('has no body when each form field is omitted', () => {
    const parameters = [{ name: 'token', in: 'formData' }, { in: 'formData' }]
    const op = post({ parameters }, { swagger: '2.0' }, { omitParams: ['token'] })
    expect(op.input).toEqual(EMPTY)
    expect(op.encoding).toBeUndefined()
  })

  it('uses multipart only when it is the one media type, of the operation or the document', () => {
    const parameters = [{ name: 'a', in: 'formData', type: 'string' }]
    const multipart = 'multipart/form-data'
    const form = 'application/x-www-form-urlencoded'
    expect(swagger({ parameters }).encoding).toBe('form')
    expect(swagger({ parameters, consumes: [multipart] }).encoding).toBe('multipart')
    expect(swagger({ parameters, consumes: [multipart, form] }).encoding).toBe('form')
    expect(swagger({ parameters }, { consumes: [multipart] }).encoding).toBe('multipart')
    expect(swagger({ parameters, consumes: [form] }, { consumes: [multipart] }).encoding).toBe(
      'form',
    )
  })
})

describe('OpenAPI responses, scopes and pages', () => {
  it('takes the first 2xx response with a JSON schema, in the order of the codes', () => {
    const responses = {
      '404': { content: json({ type: 'null' }) },
      '202': { content: json({ type: 'integer' }) },
      '201': { content: json({ type: 'string' }) },
      '200': { content: { 'text/plain': { schema: {} } } },
      '2XX': { content: { 'application/json': 'text' } },
    }
    expect(post({ responses }).output).toEqual({ type: 'string' })
    expect(post({ responses: { '200': { content: 'text' } } }).output).toBeUndefined()
    expect(post({ responses: 'text' }).output).toBeUndefined()
  })

  it('reads the Link header of the first 2xx response when no response has a schema', () => {
    const withLink = { headers: { LINK: {} } }
    expect(post({ responses: { '200': withLink, '201': {} } }).pagination).toEqual({
      style: 'link-header',
    })
    expect(post({ responses: { '200': {}, '201': withLink } }).pagination).toBeUndefined()
    expect(post({ responses: { '200': { headers: 'link' } } }).pagination).toBeUndefined()
  })

  it('collects the scopes of the operation, or else of the document', () => {
    const security = [{ oauth: ['b', 5, 'a'], key: 'text' }, 'text', { oauth: ['a', 'c'] }]
    expect(post({ security }).scopes).toEqual(['a', 'b', 'c'])
    expect(post({}, { security }).scopes).toEqual(['a', 'b', 'c'])
    expect(post({ security: [] }, { security }).scopes).toBeUndefined()
    expect(post({}, { security: 'text' }).scopes).toBeUndefined()
  })

  const cursorOf = (output: Doc): unknown =>
    post({
      parameters: [{ name: 'cursor', in: 'query' }],
      responses: { '200': { content: json({ properties: output }), headers: { Link: {} } } },
    }).pagination

  it('finds the next cursor, the items and the flag for more', () => {
    const list = { type: 'array' }
    const cursor = { style: 'cursor', cursorParam: 'cursor' }
    expect(cursorOf({ next_cursor: {}, meta: { properties: { nextToken: {} } } })).toEqual({
      ...cursor,
      nextPath: 'next_cursor',
    })
    expect(cursorOf({ paging: {}, meta: { properties: { nextToken: {} } }, rows: list })).toEqual({
      ...cursor,
      nextPath: 'meta.nextToken',
      itemsPath: 'rows',
    })
    expect(
      cursorOf({ nextToken: {}, rows: list, other: list, hasMore: {}, items: { type: 'object' } }),
    ).toEqual({ ...cursor, nextPath: 'nextToken', hasMorePath: 'hasMore' })
    expect(cursorOf({ nextToken: {}, rows: list, data: list })).toMatchObject({ itemsPath: 'data' })
  })

  it('uses the Link header when the output shows no next cursor', () => {
    expect(cursorOf({ meta: { properties: { total: {} } } })).toEqual({ style: 'link-header' })
  })

  it('does not take the first parent when it has no cursor', () => {
    expect(
      cursorOf({
        response_metadata: { properties: {} },
        meta: { properties: { nextCursor: {} } },
        pagination: { properties: { next_token: {} } },
      }),
    ).toMatchObject({ nextPath: 'meta.nextCursor' })
  })

  it('finds page and no size', () => {
    const parameters = [{ name: 'page', in: 'query' }]
    expect(post({ parameters }).pagination).toEqual({ style: 'page', pageParam: 'page' })
  })
})

describe('schemas', () => {
  it('converts boolean schemas, tuples and boolean limits', () => {
    expect(converted(true)).toEqual({})
    expect(converted(false)).toEqual({ not: {} })
    expect(converted('text')).toEqual({})
    expect(converted({ items: [{ type: 'string' }, true], additionalItems: false })).toEqual({
      prefixItems: [{ type: 'string' }, true],
      additionalItems: false,
    })
    expect(
      converted({ minimum: 1, exclusiveMinimum: true, maximum: 5, exclusiveMaximum: false }),
    ).toEqual({ exclusiveMinimum: 1, maximum: 5 })
    expect(converted({ exclusiveMinimum: true, exclusiveMaximum: 9 })).toEqual({
      exclusiveMaximum: 9,
    })
  })

  it('keeps data keywords, drops the rest, and repairs lists', () => {
    expect(
      converted({
        type: 'file',
        enum: ['a', 'a', 'b'],
        required: ['x', 'x'],
        examples: { one: 1 },
        example: 1,
        'x-note': 1,
        $id: 'a',
        properties: { x: { required: true, examples: ['e'] } },
        anyOf: 'text',
        patternProperties: 'text',
      }),
    ).toEqual({
      type: 'string',
      format: 'binary',
      enum: ['a', 'b'],
      required: ['x'],
      properties: { x: { examples: ['e'] } },
      anyOf: 'text',
      patternProperties: 'text',
    })
    expect(converted({ format: 'byte', type: 'file' })).toEqual({ format: 'byte', type: 'string' })
    expect(converted({ enum: 'text', $ref: 5 })).toEqual({ enum: 'text', $ref: 5 })
  })

  it('adds null to each kind of schema, once', () => {
    expect(nullable({ type: 'string' })).toEqual({ type: ['string', 'null'] })
    expect(nullable({ type: ['string', 'null'] })).toEqual({ type: ['string', 'null'] })
    expect(nullable({ type: 'null', enum: ['a'] })).toEqual({ type: 'null', enum: ['a'] })
    expect(nullable({ type: ['string'], enum: ['a'] })).toEqual({
      type: ['string', 'null'],
      enum: ['a', null],
    })
    expect(nullable({ type: 'string', enum: [null] })).toEqual({
      type: ['string', 'null'],
      enum: [null],
    })
    expect(nullable({ title: 'Any' })).toEqual({ title: 'Any' })
    expect(nullable({ enum: ['a'], description: 'D' })).toEqual({
      description: 'D',
      anyOf: [{ enum: ['a'] }, { type: 'null' }],
    })
    expect(nullable({ const: 1 })).toEqual({ anyOf: [{ const: 1 }, { type: 'null' }] })
  })

  it('names each definition from its pointer', () => {
    const root = {
      components: { schemas: { 'A/b c': { type: 'string' } }, other: { A: { type: 'integer' } } },
      definitions: { D: { type: 'boolean' } },
      $defs: { D: { type: 'null' } },
      '!': { type: 'number' },
    }
    const refs = [
      '#/components/schemas/A~1b c',
      '#/components/other/A',
      '#/definitions/D',
      '#/$defs/D',
      '#/!',
    ]
    expect(converted({ anyOf: refs.map($ref => ({ $ref })) }, root)).toEqual({
      anyOf: ['A_b_c', 'other.A', 'D', 'D_2', '_'].map(name => ({ $ref: `#/$defs/${name}` })),
      $defs: {
        A_b_c: { type: 'string' },
        'other.A': { type: 'integer' },
        D: { type: 'boolean' },
        D_2: { type: 'null' },
        _: { type: 'number' },
      },
    })
  })

  it('names the definition of a whole file from the file', () => {
    const load = vi.fn((path: string) =>
      path.endsWith('row.schema.json')
        ? { $ref: '/abs/deep.yaml#/x/y/z' }
        : { x: { y: { z: {} } } },
    )
    const op = post(
      { responses: { '200': { content: json({ $ref: 'row.schema.json' }) } } },
      {},
      { file: '/specs/api.json', load },
    )
    expect(load.mock.calls.map(call => call[0])).toEqual([
      '/specs/row.schema.json',
      '/abs/deep.yaml',
    ])
    expect(op.output).toEqual({
      $ref: '#/$defs/row',
      $defs: { row: { $ref: '#/$defs/deep.y.z' }, 'deep.y.z': {} },
    })
  })

  it('refuses a remote $ref, a $ref to nothing and an endless chain', () => {
    const fail = (ref: string, root: Doc = {}): (() => unknown) => {
      return () => post({ requestBody: { $ref: ref } }, root)
    }
    expect(fail('https://x.test/a.json#/b')).toThrow('Bundle the schema first')
    expect(fail('#/components/nothing')).toThrow('points at nothing (in memory:root)')
    expect(fail('#/loop', { loop: { $ref: '#/loop' } })).toThrow('does not end')
  })

  it('reads a JSON pointer through lists, and not through text', () => {
    const root = { a: [{ 'b/c': 1 }], t: 'text' }
    expect(pointerGet(root, '/a/0/b~1c')).toBe(1)
    expect(pointerGet(root, '/a/1')).toBeUndefined()
    expect(pointerGet(root, '/t/length')).toBeUndefined()
    expect(pointerGet(root, '')).toBe(root)
    expect(pointerGet(root, '/')).toBe(root)
  })
})

describe('names', () => {
  it('has a group and a verb when the operation says almost nothing', () => {
    const name = (path: string, extra: Partial<Parameters<typeof restName>[1]> = {}): string =>
      restName('acme', { method: 'GET', path, tags: [], ...extra })
    expect(name('/')).toBe('acme.api.get')
    expect(name('/{id}')).toBe('acme.api.getById')
    expect(name('/users', { tags: ['!'] })).toBe('acme.api.getUsers')
    expect(name('/users', { operationId: '..' })).toBe('acme.users.get')
  })
})

describe('GraphQL', () => {
  const SDL = /* GraphQL */ `
    type Query {
      rows("The size." first: Int = 5, old: Int @deprecated(reason: "Use first.")): BareConnection
      edges(after: String, first: Int): EdgeConnection
      odd: OddConnection
      any: Any
      deep: Deep
      need(filter: Filter!): Boolean
      list: [[String!]]!
    }
    "Which rows."
    input Filter {
      "The name."
      name: String!
      size: Int! = 1
      old: Int @deprecated(reason: "Gone.")
      kind: Kind
      and: [Filter!]
    }
    "The kind."
    enum Kind {
      A
      B
    }
    type Page {
      total: Int
    }
    type BareConnection {
      nodes: [Row!]!
      pageInfo: Page!
    }
    union Leaf = Row | Tag
    type EdgeConnection {
      edges: [Edge!]
      pageInfo: Info!
    }
    type Edge {
      cursor: String!
      node: Row
    }
    type Info {
      hasNextPage: Boolean!
      endCursor: String
    }
    type OddConnection {
      pageInfo: Info!
      count: Int
    }
    type Row {
      id: ID!
      kind: Kind!
    }
    type Tag {
      label: String
    }
    type Empty {
      need(a: Int!): Int
    }
    union Any = Row | Empty
    type Deep {
      leaf: Leaf
      empty: Empty
      rows: BareConnection
      next: Deep
    }
  `
  const read = (options: Partial<GraphqlOptions> = {}): Record<string, Doc> =>
    Object.fromEntries(
      readGraphql(SDL, { connector: 'acme', ...options }).map(op => [
        op.field,
        op as unknown as Doc,
      ]),
    )
  const ops = read()
  const inputOf = (field: string): Doc => ops[field]!['input'] as Doc

  it('copies the description, the default and deprecated of an argument', () => {
    expect(inputOf('rows')['properties']).toEqual({
      first: { type: ['integer', 'null'], description: 'The size.', default: 5 },
      old: { type: ['integer', 'null'], deprecated: true },
    })
    expect(inputOf('rows')['required']).toBeUndefined()
  })

  it('writes an input object and an enum with their texts', () => {
    expect(inputOf('need')['$defs']).toEqual({
      Filter: {
        type: 'object',
        description: 'Which rows.',
        properties: {
          name: { type: 'string', description: 'The name.' },
          size: { type: 'integer', default: 1 },
          old: { type: ['integer', 'null'], deprecated: true },
          kind: { anyOf: [{ $ref: '#/$defs/Kind' }, { type: 'null' }] },
          and: { type: ['array', 'null'], items: { $ref: '#/$defs/Filter' } },
        },
        required: ['name'],
        additionalProperties: false,
      },
      Kind: { type: 'string', enum: ['A', 'B'], description: 'The kind.' },
    })
  })

  it('selects __typename for a pageInfo with no known field, and finds no pages', () => {
    expect(ops['rows']!['document']).toContain('pageInfo {\n      __typename\n    }')
    expect(ops['rows']!['pagination']).toBeUndefined()
  })

  it('selects edges when a connection has no nodes', () => {
    expect(ops['edges']!['document']).toContain('edges {\n      cursor\n      node {')
    expect(ops['edges']!['pagination']).toMatchObject({ itemsPath: 'edges' })
    expect(ops['edges']!['name']).toBe('acme.edges.list')
  })

  it('writes the schema of the pageInfo and of a type with nothing to select', () => {
    const nullable = (type: string): Doc => ({ type: [type, 'null'] })
    expect(ops['edges']!['output']).toMatchObject({
      properties: {
        pageInfo: {
          type: 'object',
          properties: { hasNextPage: { type: 'boolean' }, endCursor: nullable('string') },
        },
      },
    })
    expect(ops['deep']!['output']).toMatchObject({
      properties: { empty: { properties: { __typename: { type: 'string' } } } },
    })
  })

  it('does not take a type with no nodes and no edges for a connection', () => {
    expect(ops['odd']!['name']).toBe('acme.odd.get')
    expect(ops['odd']!['document']).toContain('count')
  })

  it('writes no fragment for a member with nothing to select', () => {
    expect(ops['any']!['document']).toContain('... on Row {')
    expect(ops['any']!['document']).not.toContain('... on Empty')
    const output = ops['any']!['output'] as { anyOf: Doc[] }
    expect(output.anyOf[0]!['anyOf']).toHaveLength(2)
  })

  it('selects a nested union, a nested type with no scalar, and no nested connection', () => {
    const text = ops['deep']!['document'] as string
    expect(text).toContain('leaf {\n      __typename\n      ... on Row {')
    expect(text).toContain('empty {\n      __typename\n    }')
    expect(text).not.toContain('nodes')
  })

  it('wraps the lists of a list', () => {
    expect(ops['list']!['output']).toEqual({
      type: 'array',
      items: { type: ['array', 'null'], items: { type: 'string' } },
    })
  })

  it('reads odd connections, a union of one type and a mutation with no known verb', () => {
    const odd = readGraphql(
      `type Query { bare: BareConnection leafs: LeafConnection only: Only }
       type Mutation { fooBar: Int }
       type BareConnection { nodes: [Int] }
       interface Page { endCursor: String }
       type LeafConnection { edges: [Only] pageInfo: Page }
       type A { a: Int }
       union Only = A`,
      { connector: 'acme' },
    )
    expect(odd.map(op => op.name)).toEqual([
      'acme.bare.get',
      'acme.leafs.list',
      'acme.only.get',
      'acme.foo.bar',
    ])
    expect(odd[1]!.document).toBe(
      'query Leafs {\n  leafs {\n    edges {\n      __typename\n      ... on A {\n        a\n' +
        '      }\n    }\n    pageInfo {\n      __typename\n    }\n  }\n}',
    )
    expect(odd[2]!.output).toEqual({
      type: ['object', 'null'],
      properties: { __typename: { const: 'A' }, a: { type: ['integer', 'null'] } },
    })
  })

  it('takes the pages and the risk from the options, and can leave the output out', () => {
    const seen: unknown[] = []
    const changed = read({
      output: false,
      risk: operation => (operation.field === 'odd' ? 'public' : undefined),
      pagination: (operation, detected) => {
        seen.push([operation.field, detected?.style])
        return operation.field === 'odd' ? { style: 'page', pageParam: 'p' } : undefined
      },
    })
    expect(seen.slice(0, 3)).toEqual([
      ['rows', undefined],
      ['edges', 'cursor'],
      ['odd', undefined],
    ])
    expect(changed['odd']).toMatchObject({
      risk: 'public',
      pagination: { style: 'page', pageParam: 'p' },
    })
    expect(changed['edges']).toMatchObject({ risk: 'read' })
    expect(changed['edges']!['pagination']).toBeUndefined()
    expect('output' in changed['edges']!).toBe(false)
  })
})

describe('emitTypes', () => {
  const typeOf = (output: unknown, input: Doc = { type: 'object' }): string => {
    const operation = { kind: 'rest', name: 'acme.a.b', input, output }
    return emitTypes([operation as unknown as OperationManifest])
      .split('AcmeABOutput = ')[1]!
      .split('\n\n')[0]!
  }

  it('writes each kind of schema', () => {
    for (const [schema, type] of [
      [{ type: 'null' }, 'null'],
      [{ type: 'number' }, 'number'],
      [{ type: 'odd' }, 'unknown'],
      [{ type: 'array', items: 'text' }, 'Array<unknown>'],
      [{ title: 'Any' }, 'unknown'],
      [{ const: 5 }, '5'],
      [{ const: { a: 1 } }, 'unknown'],
      [{ enum: ['a', null, true] }, '"a" | null | true'],
      [{ enum: ['a', {}] }, 'unknown'],
      [{ $ref: 'other.json' }, 'unknown'],
      [{ $ref: '#/$defs/None' }, 'unknown'],
      [{ type: ['string', 'odd'] }, 'unknown'],
      [{ type: 'array', items: true }, 'Array<unknown>'],
      [{ type: 'array', items: false }, 'Array<never>'],
      [{ type: 'array' }, 'Array<unknown>'],
      [
        { type: 'array', prefixItems: [{ type: 'string' }], items: { type: 'null' } },
        '[string, ...Array<null>]',
      ],
      [{ type: 'object', additionalProperties: false }, 'Record<string, never>'],
      [{ type: 'object', additionalProperties: {} }, '{ [key: string]: unknown }'],
      [{ type: 'object', additionalProperties: { type: 'string' } }, '{ [key: string]: string }'],
      [{ anyOf: [{ type: 'string' }, { minLength: 1 }] }, 'string'],
      [{ anyOf: [{ minLength: 1 }] }, 'unknown'],
      [{ oneOf: [true, { type: 'string' }] }, 'unknown'],
      [
        { type: 'string', allOf: [{ enum: ['a', 'b'] }, { minLength: 1 }, 5] },
        'string & ("a" | "b")',
      ],
      [
        { properties: { a: true, 'b-c': false }, allOf: [] },
        '{\n  a?: unknown\n  "b-c"?: never\n}',
      ],
    ] as const) {
      expect(typeOf(schema), JSON.stringify(schema)).toBe(type)
    }
  })

  it('writes an index signature, and a comment with more lines', () => {
    const operation = {
      name: 'acme.a.b',
      input: {
        type: 'object',
        properties: { a: { type: 'string', description: ' One.\n\nTwo. ' } },
        required: ['a'],
        additionalProperties: { type: 'string' },
      },
    }
    expect(emitTypes([operation as unknown as OperationManifest])).toContain(
      'export interface AcmeABInput {\n  /**\n   * One.\n   *\n   * Two.\n   */\n' +
        '  a: string\n  [key: string]: unknown\n}\n',
    )
  })

  it('reads odd properties, and closes an object with additionalProperties false', () => {
    const odd = {
      properties: { a: null, b: 'text' },
      required: true,
      additionalProperties: false,
      allOf: [],
    }
    expect(typeOf(odd)).toBe('{\n  a?: unknown\n  b?: unknown\n}')
  })

  it('writes one type for equal definitions, and keeps the name of the map free', () => {
    const operationOf = (name: string): unknown => ({
      name,
      input: { $ref: '#/$defs/ActionMap', $defs: { ActionMap: { type: 'string' } } },
    })
    const operations = [operationOf('a.b'), operationOf('a.c')] as OperationManifest[]
    expect(emitTypes(operations).match(/^export type .*$/gm)).toEqual([
      'export type ABInput = ActionMap_2',
      'export type ACInput = ActionMap_2',
      'export type ActionMap_2 = string',
    ])
  })

  it('names a definition that has no letters', () => {
    const text = typeOf({ $ref: '#/$defs/-', $defs: { '-': { type: 'string' } } })
    expect(text).toBe('Def')
  })
})

describe('emitManifest', () => {
  const operation = (name: string, extra: Doc = {}): OperationManifest =>
    ({ kind: 'rest', name, input: { type: 'object' }, ...extra }) as unknown as OperationManifest

  it('puts a name with one part, and a group with no letters, in "operations"', () => {
    expect([...emitManifest([operation('one')]).keys()]).toEqual(['operations.ts', 'index.ts'])
    expect([...emitManifest([operation('a.b')], { group: () => '!' }).keys()]).toEqual([
      'operations.ts',
      'index.ts',
    ])
  })

  it('writes a key that it does not know after the known keys', () => {
    const text = emitManifest([operation('a.b.c', { extra: 1, risk: 'read' })]).get('b.ts')!
    expect(text.indexOf('    extra: 1,')).toBeGreaterThan(text.indexOf('    risk: "read",'))
  })

  it('keeps a schema whole when a definition clashes, and shares the rest', () => {
    const $defs = { A: { type: 'string' }, B: { $ref: '#/$defs/A' } }
    const files = emitManifest(
      [
        operation('a.b.one', { output: { $ref: '#/$defs/B', $defs } }),
        operation('a.b.two', { output: { $defs: { A: { type: 'string' } } } }),
        operation('a.b.six', { output: { $ref: '#/$defs/A', $defs: { A: { type: 'null' } } } }),
      ],
      { defs: 'shared' },
    )
    const text = files.get('b.ts')!
    expect(text).toContain('output: {"$ref":"#/$defs/B","$defs":defs("B")}')
    expect(text).toContain('output: {"$defs":defs()}')
    expect(text).toContain('output: {"$ref":"#/$defs/A","$defs":{"A":{"type":"null"}}}')
    expect(files.get('defs.ts')).toContain('  "B": ["A"],\n')
    expect(files.get('defs.ts')).not.toContain('"A": [')
  })

  it('keeps each schema whole that holds a clashing definition object', () => {
    const clash = { A: { type: 'null' } }
    const files = emitManifest(
      [
        operation('a.b.one', { output: { $defs: { A: { type: 'string' } } } }),
        operation('a.b.two', { output: { title: 'two', $defs: clash } }),
        operation('a.b.six', { output: { title: 'six', $defs: clash } }),
      ],
      { defs: 'shared' },
    )
    expect(files.get('b.ts')!.split('"$defs":{"A":{"type":"null"}}')).toHaveLength(3)
  })

  it('keeps a group in one module when one action is over the limit', () => {
    const files = emitManifest([operation('a.b.one')], { maxFileBytes: 1 })
    expect([...files.keys()]).toEqual(['b.ts', 'index.ts'])
  })
})

describe('the CLI', () => {
  const folder = (): string => mkdtempSync(join(tmpdir(), 'biscuit-codegen-edges-'))

  it('says so when there is no config in the folder', async () => {
    const cwd = folder()
    const error = vi.fn()
    expect(await runCli([], { cwd, error })).toBe(2)
    expect(error).toHaveBeenCalledWith(`No biscuit.codegen.* file in ${cwd}.`)
  })

  it('writes to the console by default, and shows each warning', async () => {
    const cwd = folder()
    mkdirSync(join(cwd, 'specs'))
    writeFileSync(join(cwd, 'specs/api.json'), JSON.stringify({ paths: { '/a': { head: {} } } }))
    const config = defineConfig({ connector: 'acme', source: { path: 'api.json' }, out: 'out' })
    writeFileSync(join(cwd, 'specs/own.json'), JSON.stringify(config))
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      expect(await runCli([`--config=${join(cwd, 'specs/own.json')}`])).toBe(0)
      expect(log.mock.calls).toEqual([['acme: 0 operations, 2 files, 2 changed (out)']])
      expect(error.mock.calls).toEqual([
        ['warning: acme: HEAD /a: skipped, the contract has no such method'],
      ])
      expect(existsSync(join(cwd, 'specs/out/index.ts'))).toBe(true)
      expect(await runCli(['--config', join(cwd, 'specs/own.json'), '--check'])).toBe(0)
      expect(log).toHaveBeenLastCalledWith('acme: 0 operations, current')
      expect(await runCli(['-h'])).toBe(0)
      expect(String(log.mock.lastCall)).toContain('Usage: biscuit-codegen')
    } finally {
      log.mockRestore()
      error.mockRestore()
    }
  })

  it('shows an error that is not an Error object', async () => {
    const cwd = folder()
    writeFileSync(join(cwd, 'biscuit.codegen.mjs'), "throw 'no schema'")
    const error = vi.fn()
    expect(await runCli([], { cwd, error })).toBe(1)
    expect(error).toHaveBeenCalledWith('no schema')
  })

  it('reads the kind of the source from the config before the file name', () => {
    const cwd = folder()
    writeFileSync(join(cwd, 'schema.txt'), 'type Query { a: Int }')
    const config = { connector: 'acme', out: 'out' }
    const source = { path: 'schema.txt', kind: 'graphql' as const }
    expect(generate({ ...config, source }, cwd).operations).toHaveLength(1)
    expect(() => generate({ ...config, source: { path: 'schema.txt' } }, cwd)).toThrow(
      'Not an OpenAPI document',
    )
  })
})
