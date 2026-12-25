import { describe, expect, it } from 'vitest'
import { fakeService, holdsSecret, recordProblems } from '../src/index.js'

const BASE = 'https://api.widgets.test/v1'
const connector = { id: 'widgets', types: [{ name: 'item', title: 'Item' }] }
const data = (value: unknown) =>
  recordProblems({ connector: 'widgets', type: 'item', id: '1', data: value }, connector)

describe('holdsSecret', () => {
  const pem = '-----BEGIN KEY-----\nabc"def\\ghi\n-----END KEY-----'

  it('finds a secret with a line break or a quote in a JSON value', () => {
    expect(holdsSecret({ meta: { key: pem } }, [pem])).toBe(true)
    expect(holdsSecret(Object.assign(new Error('no'), { details: { key: pem } }), [pem])).toBe(true)
    expect(holdsSecret({ meta: { key: 'abc' } }, [pem])).toBe(false)
  })

  it('finds such a secret in a JSON body that goes to another origin', async () => {
    const service = fakeService({ baseUrl: BASE })
    service.on('POST', 'https://other.test/x', { ok: true })
    await service.fetch('https://other.test/x', {
      method: 'POST',
      body: JSON.stringify({ key: pem }),
    })
    expect(service.authLeaks([pem])).toHaveLength(1)
  })
})

describe('recordProblems: data that JSON changes', () => {
  it.each([
    ['NaN', { score: Number.NaN }],
    ['Infinity', [Number.POSITIVE_INFINITY]],
    ['a Map', { tags: new Map([['a', 1]]) }],
    ['a function', { run: () => 1 }],
  ])('refuses %s', (_name, value) => {
    expect(data(value)).toEqual(['`data` must be plain JSON'])
  })

  it('accepts plain JSON, and a key with no value', () => {
    expect(data({ a: [1, null, 'x', { b: false }], c: undefined })).toEqual([])
  })
})

describe('fakeService', () => {
  it('fails a route of another origin that has a parameter', async () => {
    const service = fakeService({ baseUrl: BASE })
    service.on('GET', 'https://files.test/f/{id}', { ok: true })
    service.fail({ status: 500, path: 'https://files.test/f/{id}' })
    expect((await service.fetch('https://files.test/f/7')).status).toBe(500)
  })

  it.each(['https://files.test/f/a%20b', 'https://files.test/f/é', 'https://files.test/f/50%'])(
    'fails the path %s, which holds an encoded sign or a bad code',
    async path => {
      const service = fakeService({ baseUrl: BASE, strict: false })
      service.fail({ status: 500, path })
      expect((await service.fetch(path)).status).toBe(500)
    },
  )

  it('does not record a GraphQL call with no route when it is not strict', async () => {
    const service = fakeService({ baseUrl: BASE, strict: false })
    const response = await service.fetch(`${BASE}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ viewer { id } }' }),
    })
    expect(response.status).toBe(404)
    expect(service.unmatched).toEqual([])
    service.verify()
  })

  it('reads the short form of a GraphQL query with a field that is named query', async () => {
    const service = fakeService({ baseUrl: BASE })
    service.graphql('search', { query: 'a', id: '1' })
    const response = await service.fetch(`${BASE}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ search { query { id } } }' }),
    })
    expect(await response.json()).toEqual({ data: { search: { query: 'a', id: '1' } } })
  })
})

describe('the OpenAPI check', () => {
  const answer = async (schemas: Record<string, unknown>, properties: object, body: object) => {
    const service = fakeService({
      baseUrl: BASE,
      openapi: {
        openapi: '3.0.0',
        paths: {
          '/x': {
            get: {
              responses: {
                200: {
                  content: { 'application/json': { schema: { type: 'object', properties } } },
                },
              },
            },
          },
        },
        components: { schemas },
      },
    })
    service.on('GET', '/x', body)
    await service.fetch(`${BASE}/x`)
    return service.violations
  }

  it('keeps two definitions apart when their names differ in a sign only', async () => {
    const schemas = { 'a.b': { type: 'string' }, 'a-b': { type: 'number' } }
    const properties = {
      one: { $ref: '#/components/schemas/a.b' },
      two: { $ref: '#/components/schemas/a-b' },
    }
    expect(await answer(schemas, properties, { one: 'x', two: 2 })).toEqual([])
    expect(await answer(schemas, properties, { one: 'x', two: 'y' })).toHaveLength(1)
  })

  it('finds a definition whose name has an encoded sign', async () => {
    const properties = { one: { $ref: '#/components/schemas/Page%3CItem%3E' } }
    expect(await answer({ 'Page<Item>': { type: 'string' } }, properties, { one: 'x' })).toEqual([])
  })
})
