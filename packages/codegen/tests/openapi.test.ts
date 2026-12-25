// Unit tests of the OpenAPI reader. Each schema here is hand-made for one rule.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { RestOperation } from '@biscuit-ts/core'
import { describe, expect, it } from 'vitest'
import { readOpenApi, type OpenApiOptions } from '../src/index.js'

type Doc = Record<string, unknown>

function doc(paths: Doc, extra: Doc = {}): Doc {
  return { openapi: '3.0.3', info: { title: 't', version: '1' }, paths, ...extra }
}

function read(paths: Doc, extra: Doc = {}, options: Partial<OpenApiOptions> = {}): RestOperation[] {
  return readOpenApi(doc(paths, extra), { connector: 'acme', ...options })
}

function one(paths: Doc, extra: Doc = {}, options: Partial<OpenApiOptions> = {}): RestOperation {
  const [first] = read(paths, extra, options)
  if (!first) throw new Error('no operation')
  return first
}

const ok = { '204': { description: 'Done.' } }
const jsonBody = (schema: Doc, required = true): Doc => ({
  required,
  content: { 'application/json': { schema } },
})

describe('names', () => {
  it('splits an operationId at slashes and makes each part camel case', () => {
    const op = one({
      '/repos/{owner}/issues': {
        get: { operationId: 'issues/list-for-repo', tags: ['issues'], responses: ok },
      },
    })
    expect(op.name).toBe('acme.issues.listForRepo')
    expect(op.operation).toBe('GET /repos/{owner}/issues')
  })

  it('splits a snake case id at each underscore', () => {
    const op = one({
      '/chat.postMessage': { post: { operationId: 'chat_postMessage', responses: ok } },
    })
    expect(op.name).toBe('acme.chat.postMessage')
  })

  it('takes the group from the first tag when the id has one part', () => {
    const op = one({
      '/x': { get: { operationId: 'getCapabilities', tags: ['Meta data'], responses: ok } },
    })
    expect(op.name).toBe('acme.metaData.getCapabilities')
  })

  it('takes the group from the path when there is no tag, without the version part', () => {
    const op = one({ '/v1/users/{user_id}': { get: { operationId: 'get-user', responses: ok } } })
    expect(op.name).toBe('acme.users.getUser')
  })

  it('builds a name from the method and the path when there is no id', () => {
    const ops = read({
      '/users/{id}/keys': {
        get: { responses: ok },
        post: { responses: ok },
        delete: { responses: ok },
      },
    })
    expect(ops.map(op => op.name)).toEqual([
      'acme.users.getUsersByIdKeys',
      'acme.users.createUsersByIdKeys',
      'acme.users.deleteUsersByIdKeys',
    ])
  })

  it('keeps names unique and tells the caller', () => {
    const warnings: string[] = []
    const ops = read(
      {
        '/a': { get: { operationId: 'things/list', responses: ok } },
        '/b': { get: { operationId: 'things/list', responses: ok } },
      },
      {},
      { warn: message => warnings.push(message) },
    )
    expect(ops.map(op => op.name)).toEqual(['acme.things.list', 'acme.things.list2'])
    expect(warnings).toHaveLength(1)
  })

  it('uses the name override, and the default when it returns undefined', () => {
    const ops = read(
      {
        '/a': { get: { operationId: 'a/list', responses: ok } },
        '/b': { get: { operationId: 'b/list', responses: ok } },
      },
      {},
      { name: op => (op.path === '/a' ? 'acme.custom.name' : undefined) },
    )
    expect(ops.map(op => op.name)).toEqual(['acme.custom.name', 'acme.b.list'])
  })
})

describe('risk', () => {
  const paths = {
    '/things': {
      get: { operationId: 'things/list', responses: ok },
      post: { operationId: 'things/create', responses: ok },
      put: { operationId: 'things/replace', responses: ok },
      patch: { operationId: 'things/update', responses: ok },
      delete: { operationId: 'things/whatever', responses: ok },
    },
    '/things/archive': { post: { operationId: 'things/archive-all', responses: ok } },
    '/things/unarchive': { post: { operationId: 'things/unarchive', responses: ok } },
    '/things/purge': { put: { operationId: 'things_purge', responses: ok } },
    '/things/remove': { post: { operationId: 'things/remove-member', responses: ok } },
    '/things/destroy': { post: { operationId: 'destroyThing', responses: ok } },
  }

  it('gives read to GET, destructive to DELETE and to destructive names, write to the rest', () => {
    const risks = Object.fromEntries(read(paths).map(op => [op.operation, op.risk]))
    expect(risks).toEqual({
      'GET /things': 'read',
      'POST /things': 'write',
      'PUT /things': 'write',
      'PATCH /things': 'write',
      'DELETE /things': 'destructive',
      'POST /things/archive': 'destructive',
      'POST /things/unarchive': 'write',
      'PUT /things/purge': 'destructive',
      'POST /things/remove': 'destructive',
      'POST /things/destroy': 'destructive',
    })
  })

  it('never gives public by default, and takes it from the override', () => {
    expect(read(paths).some(op => op.risk === 'public')).toBe(false)
    const ops = read(
      paths,
      {},
      {
        risk: (op, fallback) => {
          expect(['read', 'write', 'destructive']).toContain(fallback)
          return op.operationId === 'things/create' ? 'public' : undefined
        },
      },
    )
    expect(ops.find(op => op.operation === 'POST /things')?.risk).toBe('public')
    expect(ops.find(op => op.operation === 'GET /things')?.risk).toBe('read')
  })
})

describe('include and exclude', () => {
  const paths = {
    '/a': {
      get: { operationId: 'a/list', responses: ok },
      post: { operationId: 'a/create', responses: ok },
    },
    '/b': { get: { operationId: 'b/list', responses: ok } },
  }

  it('keeps the operations that a string, a wildcard, a pattern or a function matches', () => {
    expect(read(paths, {}, { include: ['GET /a'] }).map(op => op.name)).toEqual(['acme.a.list'])
    expect(read(paths, {}, { include: ['acme.a.*'] })).toHaveLength(2)
    expect(read(paths, {}, { include: [/list$/] })).toHaveLength(2)
    expect(read(paths, {}, { include: ['b/list'] }).map(op => op.name)).toEqual(['acme.b.list'])
    expect(read(paths, {}, { include: op => op.method === 'POST' })).toHaveLength(1)
  })

  it('drops the operations that exclude matches', () => {
    expect(read(paths, {}, { exclude: ['a/*'] }).map(op => op.name)).toEqual(['acme.b.list'])
    expect(read(paths, {}, { include: [/^acme\.a\./], exclude: ['POST /a'] })).toHaveLength(1)
  })
})

describe('input', () => {
  it('puts path, query, header and body keys in one flat object and records each location', () => {
    const op = one({
      '/repos/{owner}/issues': {
        parameters: [{ name: 'owner', in: 'path', required: true, schema: { type: 'string' } }],
        post: {
          operationId: 'issues/create',
          parameters: [
            {
              name: 'dry_run',
              in: 'query',
              description: 'Change nothing.',
              schema: { type: 'boolean' },
            },
            { name: 'X-Trace', in: 'header', required: true, schema: { type: 'string' } },
            { name: 'session', in: 'cookie', schema: { type: 'string' } },
            { name: 'Authorization', in: 'header', schema: { type: 'string' } },
          ],
          requestBody: jsonBody({
            type: 'object',
            properties: {
              title: { type: 'string' },
              labels: { type: 'array', items: { type: 'string' } },
            },
            required: ['title'],
            additionalProperties: false,
          }),
          responses: ok,
        },
      },
    })
    expect(op.input).toEqual({
      type: 'object',
      properties: {
        owner: { type: 'string' },
        dry_run: { type: 'boolean', description: 'Change nothing.' },
        'X-Trace': { type: 'string' },
        title: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
      },
      required: ['owner', 'X-Trace', 'title'],
      additionalProperties: false,
    })
    expect(op.params).toEqual({
      owner: 'path',
      dry_run: 'query',
      'X-Trace': 'header',
      title: 'body',
      labels: 'body',
    })
    expect(op.bodyKey).toBeUndefined()
    expect(op.encoding).toBeUndefined()
    expect(op.method).toBe('POST')
    expect(op.path).toBe('/repos/{owner}/issues')
    expect(op.generated).toBe(true)
  })

  it('lets an operation parameter replace a path-item parameter', () => {
    const op = one({
      '/a/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        get: {
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
          responses: ok,
        },
      },
    })
    expect(op.input['properties']).toEqual({ id: { type: 'integer' } })
  })

  it('resolves a parameter $ref and a requestBody $ref', () => {
    const op = one(
      {
        '/a': {
          post: {
            parameters: [{ $ref: '#/components/parameters/page' }],
            requestBody: { $ref: '#/components/requestBodies/thing' },
            responses: ok,
          },
        },
      },
      {
        components: {
          parameters: { page: { name: 'page', in: 'query', schema: { type: 'integer' } } },
          requestBodies: { thing: jsonBody({ $ref: '#/components/schemas/thing' }) },
          schemas: {
            thing: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
          },
        },
      },
    )
    expect(op.input).toEqual({
      type: 'object',
      properties: { page: { type: 'integer' }, name: { type: 'string' } },
      required: ['name'],
    })
    expect(op.params).toEqual({ page: 'query', name: 'body' })
  })

  it('keeps the body whole under bodyKey when a property has the name of a parameter', () => {
    const op = one({
      '/vars/{name}': {
        patch: {
          parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody({
            type: 'object',
            properties: { name: { type: 'string' }, value: { type: 'string' } },
          }),
          responses: ok,
        },
      },
    })
    expect(op.bodyKey).toBe('body')
    expect(op.params).toEqual({ name: 'path', body: 'body' })
    expect(op.input['required']).toEqual(['name', 'body'])
    expect((op.input['properties'] as Doc)['body']).toEqual({
      type: 'object',
      properties: { name: { type: 'string' }, value: { type: 'string' } },
    })
  })

  it('keeps a body that is not an object whole, and picks a free key', () => {
    const op = one({
      '/labels': {
        put: {
          parameters: [{ name: 'body', in: 'query', schema: { type: 'string' } }],
          requestBody: jsonBody({ type: 'array', items: { type: 'string' } }, false),
          responses: ok,
        },
      },
    })
    expect(op.bodyKey).toBe('requestBody')
    expect(op.params).toEqual({ body: 'query', requestBody: 'body' })
    expect(op.input['required']).toBeUndefined()
  })

  it('keeps a oneOf body whole', () => {
    const op = one({
      '/a': {
        post: {
          requestBody: jsonBody({
            oneOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'array' }],
          }),
          responses: ok,
        },
      },
    })
    expect(op.bodyKey).toBe('body')
  })

  it('hoists a body whose anyOf only says which properties are needed', () => {
    const op = one({
      '/a': {
        patch: {
          requestBody: jsonBody({
            type: 'object',
            properties: { state: { type: 'string' }, assignees: { type: 'array' } },
            anyOf: [{ required: ['state'] }, { required: ['assignees'] }],
          }),
          responses: ok,
        },
      },
    })
    expect(op.bodyKey).toBeUndefined()
    expect(op.input['anyOf']).toEqual([{ required: ['state'] }, { required: ['assignees'] }])
    expect(Object.keys(op.input['properties'] as Doc)).toEqual(['state', 'assignees'])
  })

  it('hoists a property that has the name of an Object.prototype member', () => {
    const op = one({
      '/things': {
        post: {
          requestBody: jsonBody({
            type: 'object',
            properties: { constructor: { type: 'string' }, name: { type: 'string' } },
            required: ['constructor', 'toString', 'name'],
            anyOf: [{ required: ['name'], properties: { valueOf: { type: 'string' } } }],
          }),
          responses: ok,
        },
      },
    })
    expect(op.bodyKey).toBeUndefined()
    expect(op.params).toEqual({ constructor: 'body', name: 'body' })
    expect(op.input['required']).toEqual(['constructor', 'name'])
    expect(op.input['anyOf']).toHaveLength(1)
  })

  it('keeps a body whole when it has a property named __proto__', () => {
    // An assignment of this name to the input sets its prototype, so the property would go away.
    const schema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"},"name":{"type":"string"}},"required":["__proto__"]}',
    ) as unknown
    const op = one({ '/a': { post: { requestBody: jsonBody(schema), responses: ok } } })
    expect(op.bodyKey).toBe('body')
    expect(op.params).toEqual({ body: 'body' })
    expect(JSON.stringify(op.input['properties'])).toBe(JSON.stringify({ body: schema }))
  })

  it('drops the second of two parameters with one name, and tells the caller', () => {
    const warnings: string[] = []
    const op = one(
      {
        '/a/{id}': {
          get: {
            parameters: [
              { name: 'id', in: 'query', schema: { type: 'integer' } },
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            ],
            responses: ok,
          },
        },
      },
      {},
      { warn: message => warnings.push(message) },
    )
    expect(op.params).toEqual({ id: 'path' })
    expect(op.input['properties']).toEqual({ id: { type: 'string' } })
    expect(warnings[0]).toContain('dropped the query parameter "id"')
  })

  it('leaves out the parameters that omitParams names', () => {
    const paths = {
      '/a': {
        get: {
          parameters: [
            { name: 'token', in: 'query', schema: { type: 'string' } },
            { name: 'Api-Version', in: 'header', schema: { type: 'string' } },
            { name: 'q', in: 'query', schema: { type: 'string' } },
          ],
          responses: ok,
        },
      },
    }
    expect(one(paths, {}, { omitParams: ['token', 'Api-Version'] }).params).toEqual({ q: 'query' })
    expect(one(paths, {}, { omitParams: param => param.in === 'header' }).params).toEqual({
      token: 'query',
      q: 'query',
    })
  })

  it('sets form and multipart encoding from the media type', () => {
    const body = (type: string): Doc => ({
      content: { [type]: { schema: { type: 'object', properties: { a: { type: 'string' } } } } },
    })
    const ops = read({
      '/form': { post: { requestBody: body('application/x-www-form-urlencoded'), responses: ok } },
      '/multi': { post: { requestBody: body('multipart/form-data'), responses: ok } },
      '/json': { post: { requestBody: body('application/vnd.api+json'), responses: ok } },
    })
    expect(ops.map(op => op.encoding)).toEqual(['form', 'multipart', undefined])
    expect(ops.every(op => op.params['a'] === 'body')).toBe(true)
  })

  it('holds a text body under bodyKey and warns: the contract has no encoding for it', () => {
    const warnings: string[] = []
    const op = one(
      {
        '/md': {
          post: {
            requestBody: { content: { 'text/plain': { schema: { type: 'string' } } } },
            responses: ok,
          },
        },
      },
      {},
      { warn: message => warnings.push(message) },
    )
    expect(op.bodyKey).toBe('body')
    expect(op.encoding).toBeUndefined()
    expect(warnings[0]).toContain('text/plain')
  })

  it('adds pathPrefix to the path but not to the operation id', () => {
    const op = one({ '/a': { get: { responses: ok } } }, {}, { pathPrefix: '/api' })
    expect(op.path).toBe('/api/a')
    expect(op.operation).toBe('GET /a')
  })

  it('skips HEAD, OPTIONS and TRACE with a warning', () => {
    const warnings: string[] = []
    const ops = read(
      { '/a': { head: { responses: ok }, options: { responses: ok }, get: { responses: ok } } },
      {},
      { warn: message => warnings.push(message) },
    )
    expect(ops).toHaveLength(1)
    expect(warnings).toHaveLength(2)
  })
})

describe('schemas', () => {
  const components = {
    schemas: {
      issue: {
        type: 'object',
        properties: {
          id: { type: 'integer', example: 1 },
          author: { $ref: '#/components/schemas/user' },
          parent: { $ref: '#/components/schemas/issue' },
          closed_at: { type: 'string', format: 'date-time', nullable: true },
          state: { type: 'string', enum: ['open', 'closed'], nullable: true },
          assignee: { allOf: [{ $ref: '#/components/schemas/user' }], nullable: true },
          score: {
            type: 'number',
            minimum: 0,
            exclusiveMinimum: true,
            maximum: 5,
            exclusiveMaximum: false,
          },
          tags: { type: 'array', items: { type: 'string' }, 'x-internal': true },
        },
        required: ['id', 'id'],
        xml: { name: 'issue' },
        'not a keyword': null,
        discriminator: { propertyName: 'kind' },
      },
      user: { type: 'object', properties: { login: { type: 'string' } } },
      unused: { type: 'object', properties: { big: { type: 'string' } } },
    },
  }
  const paths = {
    '/issues/{id}': {
      get: {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: {
          '404': { description: 'No.' },
          '200': {
            description: 'Yes.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/issue' } } },
          },
        },
      },
      put: {
        requestBody: jsonBody({
          type: 'object',
          properties: { author: { $ref: '#/components/schemas/user' } },
        }),
        responses: {
          '201': {
            description: 'Made.',
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/user' } },
              },
            },
          },
        },
      },
    },
  }

  it('bundles only the reachable definitions into $defs, also for a schema that points at itself', () => {
    const [get, put] = read(paths, { components })
    expect(get?.output?.['$ref']).toBe('#/$defs/issue')
    expect(Object.keys(get?.output?.['$defs'] as Doc)).toEqual(['issue', 'user'])
    expect(put?.input['properties']).toEqual({ author: { $ref: '#/$defs/user' } })
    expect(Object.keys(put?.input['$defs'] as Doc)).toEqual(['user'])
    expect(put?.output).toEqual({
      type: 'array',
      items: { $ref: '#/$defs/user' },
      $defs: { user: { type: 'object', properties: { login: { type: 'string' } } } },
    })
  })

  it('converts OpenAPI 3.0 keywords to JSON Schema 2020-12', () => {
    const issue = (one(paths, { components }).output?.['$defs'] as Record<string, Doc>)['issue']
    const properties = issue?.['properties'] as Record<string, Doc>
    expect(properties['id']).toEqual({ type: 'integer' })
    expect(properties['closed_at']).toEqual({ type: ['string', 'null'], format: 'date-time' })
    expect(properties['state']).toEqual({
      type: ['string', 'null'],
      enum: ['open', 'closed', null],
    })
    expect(properties['assignee']).toEqual({
      anyOf: [{ allOf: [{ $ref: '#/$defs/user' }] }, { type: 'null' }],
    })
    expect(properties['score']).toEqual({ type: 'number', exclusiveMinimum: 0, maximum: 5 })
    expect(properties['tags']).toEqual({ type: 'array', items: { type: 'string' } })
    expect(issue?.['required']).toEqual(['id'])
    expect(issue).not.toHaveProperty('xml')
    expect(issue).not.toHaveProperty('discriminator')
    expect(issue).not.toHaveProperty('not a keyword')
  })

  it('writes schemas that a JSON Schema validator accepts and applies', () => {
    const [get] = read(paths, { components })
    const ajv = new Ajv2020({ strict: false, strictSchema: true, validateFormats: false })
    const validate = ajv.compile(get!.output!)
    expect(
      validate({ id: 1, closed_at: null, state: null, assignee: null, parent: { id: 2 } }),
    ).toBe(true)
    expect(validate({ id: 1, parent: { id: 'x' } })).toBe(false)
    expect(validate({ id: 1, score: 0 })).toBe(false)
    expect(ajv.compile(get!.input)({ id: 3 })).toBe(true)
    expect(ajv.compile(get!.input)({})).toBe(false)
  })

  it('takes the output from the first 2xx response with a JSON schema', () => {
    const op = one({
      '/a': {
        post: {
          responses: {
            default: {
              description: 'Error',
              content: { 'application/json': { schema: { type: 'string' } } },
            },
            '204': { description: 'Empty.' },
            '202': {
              description: 'Later.',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
    })
    expect(op.output).toEqual({ type: 'object' })
    expect(one({ '/a': { delete: { responses: ok } } }).output).toBeUndefined()
  })

  it('leaves the output out when the option says so', () => {
    expect(one(paths, { components }, { output: false }).output).toBeUndefined()
  })

  it('reads a YAML file and follows $refs to other files', () => {
    const file = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/pets.openapi.yaml')
    const [op] = readOpenApi(readFileSync(file, 'utf8'), { connector: 'pets', file })
    expect(op?.name).toBe('pets.pets.getPet')
    expect(op?.input['properties']).toEqual({ id: { $ref: '#/$defs/pet.id' } })
    expect(op?.output?.['$ref']).toBe('#/$defs/pet')
    expect(Object.keys(op?.output?.['$defs'] as Doc)).toEqual(['owner', 'pet', 'pet.id'])
    const pet = (op?.output?.['$defs'] as Record<string, Doc>)['pet']
    expect(pet).not.toHaveProperty('$id')
    expect(pet).not.toHaveProperty('$defs')
    expect((pet?.['properties'] as Doc)['friends']).toEqual({
      type: 'array',
      items: { $ref: '#/$defs/pet' },
    })
    const ajv = new Ajv2020({ strict: false, strictSchema: true })
    expect(ajv.compile(op!.output!)({ id: 'a', friends: [{ id: 'b' }] })).toBe(true)
    expect(ajv.compile(op!.output!)({ id: '' })).toBe(false)
  })

  it('refuses a $ref to another file when it does not know where the document is', () => {
    expect(() =>
      read({
        '/a': {
          get: {
            responses: {
              '200': {
                description: '',
                content: { 'application/json': { schema: { $ref: 'other.json' } } },
              },
            },
          },
        },
      }),
    ).toThrow(/pass the "file" option/)
  })

  it('refuses a document with no paths', () => {
    expect(() => readOpenApi({ openapi: '3.1.0' }, { connector: 'x' })).toThrow(/no "paths"/)
  })
})

describe('metadata', () => {
  it('reads title, description, deprecated and scopes', () => {
    const [a, b, c] = read(
      {
        '/a': {
          get: {
            operationId: 'a/list',
            summary: 'List things',
            description: 'Lists each thing.',
            deprecated: true,
            responses: ok,
          },
          post: {
            operationId: 'a/create-thing',
            security: [{ oauth: ['things:write', 'admin'] }, { oauth: ['admin'] }],
            responses: ok,
          },
          put: { operationId: 'a/replace', security: [], responses: ok },
        },
      },
      { security: [{ oauth: ['things:read'] }] },
    )
    expect(a).toMatchObject({
      title: 'List things',
      description: 'Lists each thing.',
      deprecated: true,
      scopes: ['things:read'],
      connector: 'acme',
      kind: 'rest',
    })
    expect(b).toMatchObject({
      title: 'Create thing',
      description: 'POST /a',
      scopes: ['admin', 'things:write'],
    })
    expect(b).not.toHaveProperty('deprecated')
    expect(c).not.toHaveProperty('scopes')
  })
})

describe('pagination', () => {
  const list = (parameters: string[], response: Doc = { description: '' }): Doc => ({
    get: {
      parameters: parameters.map(name => ({ name, in: 'query', schema: { type: 'string' } })),
      responses: { '200': response },
    },
  })
  const json = (schema: Doc): Doc => ({
    description: '',
    content: { 'application/json': { schema } },
  })

  it('finds page and per_page', () => {
    expect(one({ '/a': list(['page', 'per_page']) }).pagination).toEqual({
      style: 'page',
      pageParam: 'page',
      sizeParam: 'per_page',
    })
    expect(one({ '/a': list(['page']) }).pagination).toEqual({ style: 'page', pageParam: 'page' })
  })

  it('finds a Link header when there is no page parameter', () => {
    const op = one({
      '/a': list(['since'], { description: '', headers: { Link: { schema: { type: 'string' } } } }),
    })
    expect(op.pagination).toEqual({ style: 'link-header' })
  })

  it('finds a cursor parameter with the next cursor in the output', () => {
    const op = one({
      '/a': list(
        ['start_cursor', 'page_size'],
        json({
          type: 'object',
          properties: {
            results: { type: 'array' },
            next_cursor: { type: 'string' },
            has_more: { type: 'boolean' },
          },
        }),
      ),
    })
    expect(op.pagination).toEqual({
      style: 'cursor',
      cursorParam: 'start_cursor',
      nextPath: 'next_cursor',
      itemsPath: 'results',
      hasMorePath: 'has_more',
    })
  })

  it('finds a next cursor one level down, through a $ref', () => {
    const op = one(
      { '/a': list(['cursor'], json({ $ref: '#/components/schemas/page' })) },
      {
        components: {
          schemas: {
            page: {
              type: 'object',
              properties: {
                channels: { type: 'array' },
                response_metadata: { $ref: '#/components/schemas/meta' },
              },
            },
            meta: { type: 'object', properties: { next_cursor: { type: 'string' } } },
          },
        },
      },
    )
    expect(op.pagination).toEqual({
      style: 'cursor',
      cursorParam: 'cursor',
      nextPath: 'response_metadata.next_cursor',
      itemsPath: 'channels',
    })
  })

  it('finds a cursor in the body of a POST', () => {
    const op = one({
      '/search': {
        post: {
          requestBody: jsonBody({
            type: 'object',
            properties: { query: { type: 'string' }, start_cursor: { type: 'string' } },
          }),
          responses: {
            '200': json({ type: 'object', properties: { next_cursor: { type: 'string' } } }),
          },
        },
      },
    })
    expect(op.pagination).toMatchObject({
      style: 'cursor',
      cursorParam: 'start_cursor',
      nextPath: 'next_cursor',
    })
  })

  it('gives none when the output does not show the next cursor, and takes an override', () => {
    const paths = { '/a': list(['cursor'], json({ type: 'object' })) }
    expect(one(paths).pagination).toBeUndefined()
    const fixed = { style: 'cursor', cursorParam: 'cursor', nextPath: 'meta.next' } as const
    expect(one(paths, {}, { pagination: (_op, detected) => detected ?? fixed }).pagination).toEqual(
      fixed,
    )
    expect(
      one({ '/a': list(['page']) }, {}, { pagination: () => undefined }).pagination,
    ).toBeUndefined()
  })
})

describe('Swagger 2.0', () => {
  const swagger = {
    swagger: '2.0',
    info: { title: 't', version: '1' },
    basePath: '/api',
    securityDefinitions: {
      auth: { type: 'oauth2', flow: 'accessCode', scopes: { 'chat:write': '' } },
    },
    definitions: {
      message: {
        type: 'object',
        properties: {
          ts: { $ref: '#/definitions/ts' },
          text: { type: 'string', 'x-nullable': true },
        },
      },
      ts: { type: 'string', pattern: '^\\d+\\.\\d+$' },
    },
    paths: {
      '/chat.postMessage': {
        post: {
          operationId: 'chat_postMessage',
          consumes: ['application/x-www-form-urlencoded', 'application/json'],
          parameters: [
            { name: 'token', in: 'header', required: true, type: 'string' },
            {
              name: 'channel',
              in: 'formData',
              required: true,
              type: 'string',
              description: 'The channel.',
            },
            { name: 'unfurl', in: 'formData', type: 'boolean' },
          ],
          security: [{ auth: ['chat:write'] }],
          responses: {
            '200': {
              description: 'ok',
              schema: {
                type: 'object',
                properties: { message: { $ref: '#/definitions/message' } },
              },
            },
          },
        },
      },
      '/files.upload': {
        post: {
          operationId: 'files_upload',
          consumes: ['multipart/form-data', 'application/x-www-form-urlencoded'],
          parameters: [{ name: 'file', in: 'formData', type: 'file' }],
          responses: { '200': { description: 'ok' } },
        },
      },
      '/things': {
        post: {
          operationId: 'things_create',
          parameters: [
            { name: 'limit', in: 'query', type: 'integer', maximum: 100, default: 10 },
            {
              name: 'ids',
              in: 'query',
              type: 'array',
              items: { type: 'string' },
              collectionFormat: 'csv',
            },
            {
              name: 'payload',
              in: 'body',
              required: true,
              schema: { $ref: '#/definitions/message' },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    },
  }
  const ops = readOpenApi(swagger, { connector: 'slack', omitParams: ['token'] })
  const [post, upload, create] = ops

  it('turns formData parameters into body keys with form encoding', () => {
    expect(post).toMatchObject({
      name: 'slack.chat.postMessage',
      encoding: 'form',
      method: 'POST',
      path: '/chat.postMessage',
      scopes: ['chat:write'],
    })
    expect(post?.params).toEqual({ channel: 'body', unfurl: 'body' })
    expect(post?.input).toEqual({
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'The channel.' },
        unfurl: { type: 'boolean' },
      },
      required: ['channel'],
    })
  })

  it('reads the response schema, definitions and x-nullable', () => {
    expect(post?.output).toEqual({
      type: 'object',
      properties: { message: { $ref: '#/$defs/message' } },
      $defs: {
        message: {
          type: 'object',
          properties: { ts: { $ref: '#/$defs/ts' }, text: { type: ['string', 'null'] } },
        },
        ts: { type: 'string', pattern: '^\\d+\\.\\d+$' },
      },
    })
  })

  it('uses multipart for a file parameter', () => {
    expect(upload?.encoding).toBe('multipart')
    expect(upload?.input['properties']).toEqual({ file: { type: 'string', format: 'binary' } })
  })

  it('reads a body parameter and typed query parameters', () => {
    expect(create?.encoding).toBeUndefined()
    expect(create?.params).toEqual({ limit: 'query', ids: 'query', ts: 'body', text: 'body' })
    expect((create?.input['properties'] as Doc)['limit']).toEqual({
      type: 'integer',
      maximum: 100,
      default: 10,
    })
    expect((create?.input['properties'] as Doc)['ids']).toEqual({
      type: 'array',
      items: { type: 'string' },
    })
  })
})
