// The handler with a fake client and no store: each query that it sends, and each document.
import type { Query, QueryPage, StoredRecord } from '@biscuit-ts/core'
import { describe, expect, test } from 'vitest'
import {
  RecordNotFoundError,
  biscuitHandler,
  linksUrl,
  queryUrl,
  recordUrl,
  recordsUrl,
  resourceId,
  type HandlerOptions,
  type JsonApiDocument,
  type JsonApiResource,
} from '../src/index.js'

const record = (type: string, id: string, more: Partial<StoredRecord> = {}): StoredRecord => ({
  connector: 'acme',
  type,
  id,
  data: { n: id },
  tenant: 't1',
  connectionId: 'c1',
  syncedAt: '2026-01-01T00:00:00Z',
  ...more,
})
const refTo = (type: string, id: string) => ({ connector: 'acme', type, id })
const user = (id: string) => record('user', id, { shared: { type: 'person', name: id } })
const message = (id: string, author: string) =>
  record('message', id, {
    shared: { type: 'message', body: id, author: refTo('user', author) },
  })

function setup(records: StoredRecord[], options: HandlerOptions = {}, cursor?: string) {
  const queries: Query[] = []
  const handler = biscuitHandler(
    {
      async query(query): Promise<QueryPage> {
        queries.push(query)
        const found = records.filter(
          item =>
            (!query.type || item.type === query.type) &&
            (!query.ids || query.ids.includes(item.id)),
        )
        // The mirror gives its own order, not the order of the ids.
        return { records: found, ...(cursor ? { cursor } : {}) }
      },
      records: {
        get: async ref => records.find(item => resourceId(item) === resourceId(ref)),
        links: async ref => [
          { from: ref, to: refTo('user', 'ada'), relation: 'mentions', source: 'text' },
        ],
      },
    },
    options,
  )
  const next = (request: unknown) => Promise.resolve({ next: request })
  const answer = (url?: string) =>
    handler.request({ request: { url } } as never, next as never) as unknown as Promise<
      JsonApiDocument<JsonApiResource[]>
    >
  return { queries, answer }
}
const ids = (resources: readonly JsonApiResource[] | undefined) =>
  resources?.map(resource => `${resource.type}/${resource.id}`)

describe('biscuitHandler with no store', () => {
  test('gives each other request to the next handler', async () => {
    const { answer } = setup([])
    expect(await answer()).toEqual({ next: { url: undefined } })
    expect(await answer('https://x')).toEqual({ next: { url: 'https://x' } })
  })

  test('loads a list of refs in groups, and keeps the order of the refs', async () => {
    const { answer, queries } = setup([user('ada'), user('bob'), message('m1', 'ada')])
    const refs = [refTo('user', 'bob'), refTo('message', 'm1'), refTo('user', 'ada')]
    const document = await answer(recordsUrl(refs))
    expect(ids(document.data)).toEqual([
      'biscuit-person/acme:user:bob',
      'biscuit-message/acme:message:m1',
      'biscuit-person/acme:user:ada',
    ])
    expect(document.data[1]?.relationships?.['authorRecord']?.data).toEqual({
      type: 'biscuit-person',
      id: 'acme:user:ada',
    })
    expect(queries).toEqual([
      { connectors: ['acme'], type: 'user', ids: ['bob', 'ada'], limit: 2 },
      { connectors: ['acme'], type: 'message', ids: ['m1'], limit: 1 },
    ])
  })

  test('sends 200 ids at most in one query', async () => {
    const { answer, queries } = setup([])
    const refs = Array.from({ length: 401 }, (_, id) => refTo('user', String(id)))
    expect((await answer(recordsUrl(refs))).data).toEqual([])
    expect(queries.map(query => query.limit)).toEqual([200, 200, 1])
    expect(queries.flatMap(query => query.ids)).toEqual(refs.map(ref => ref.id))
  })

  test('gives one record in the view of the request', async () => {
    const plain = record('label', 'l1')
    const { answer, queries } = setup([user('ada'), message('m1', 'ada'), plain])
    const one = async (type: string, id: string, options?: Parameters<typeof recordUrl>[1]) => {
      const document = await answer(recordUrl(refTo(type, id), options))
      const data = document.data as unknown as JsonApiResource
      return [`${data.type}/${data.id}`, ids(document.included)]
    }
    expect(await one('message', 'm1')).toEqual(['biscuit-message/acme:message:m1', undefined])
    expect(await one('message', 'm1', { view: 'native' })).toEqual([
      'biscuit-acme-message/m1',
      undefined,
    ])
    expect(await one('label', 'l1')).toEqual(['biscuit-acme-label/l1', undefined])
    expect(queries).toEqual([])
    expect(await one('message', 'm1', { include: true })).toEqual([
      'biscuit-message/acme:message:m1',
      ['biscuit-person/acme:user:ada'],
    ])
    await expect(one('label', 'l1', { view: 'shared' })).rejects.toThrow(RecordNotFoundError)
    await expect(one('label', 'l2')).rejects.toThrow('Biscuit has no record acme:label:l2.')
  })

  test('gives a page: the view, the related records and the next page', async () => {
    const { answer, queries } = setup(
      [message('m1', 'ada'), message('m2', 'ada'), user('ada')],
      {},
      'c2',
    )
    const native = await answer(queryUrl({ type: 'message' }))
    expect(queries).toEqual([{ type: 'message' }])
    expect(native).not.toHaveProperty('included')
    expect(ids(native.data)).toEqual(['biscuit-acme-message/m1', 'biscuit-acme-message/m2'])
    expect(native.links).toEqual({ next: queryUrl({ type: 'message', cursor: 'c2' }) })
    const query = { type: 'message', shared: true }
    const shared = await answer(queryUrl(query, { include: true }))
    expect(ids(shared.data)).toEqual([
      'biscuit-message/acme:message:m1',
      'biscuit-message/acme:message:m2',
    ])
    expect(ids(shared.included)).toEqual(['biscuit-person/acme:user:ada'])
    expect(shared.links).toEqual({ next: queryUrl({ ...query, cursor: 'c2' }, { include: true }) })
    expect(queries.at(-1)).toEqual({ connectors: ['acme'], type: 'user', ids: ['ada'], limit: 1 })
    // The records that the page holds are not loaded again.
    queries.length = 0
    await answer(queryUrl({ shared: true }, { include: true }))
    expect(queries).toHaveLength(1)
    const last = await setup([user('ada')]).answer(queryUrl({ shared: true }, { view: 'native' }))
    expect(ids(last.data)).toEqual(['biscuit-acme-user/ada'])
    expect(last).not.toHaveProperty('links')
  })

  test('asks the resolver of the app for a type that it did not see', async () => {
    const records = [message('m1', 'ada')]
    const typeOf = async (options: HandlerOptions) => {
      const { answer } = setup(records, options)
      const { data } = await answer(queryUrl({ shared: true }))
      return (data[0]?.relationships?.['authorRecord']?.data as { type: string }).type
    }
    expect(await typeOf({})).toBe('biscuit-person')
    expect(await typeOf({ sharedTypeOf: () => 'repo' })).toBe('biscuit-repo')
  })

  test('learns the shared type of a ref from each record that it reads', async () => {
    const team = record('user', 'ada', { shared: { type: 'repo', name: 'ada' } })
    const typeAfter = async (url: string) => {
      const { answer } = setup([message('m1', 'ada'), team])
      const before = await answer(recordUrl(refTo('message', 'm1')))
      await answer(url)
      const after = await answer(recordUrl(refTo('message', 'm1')))
      return [before, after].map(({ data }) => {
        const { relationships } = data as unknown as JsonApiResource
        return (relationships?.['authorRecord']?.data as { type: string }).type
      })
    }
    for (const url of [
      recordUrl(refTo('user', 'ada')),
      queryUrl({ type: 'user' }),
      recordsUrl([refTo('user', 'ada')]),
    ]) {
      expect(await typeAfter(url), url).toEqual(['biscuit-person', 'biscuit-repo'])
    }
  })

  test('gives the links', async () => {
    const { answer } = setup([])
    const { data } = await answer(linksUrl(refTo('message', 'm1')))
    expect(data[0]?.attributes).toMatchObject({ relation: 'mentions', toId: 'acme:user:ada' })
  })
})
