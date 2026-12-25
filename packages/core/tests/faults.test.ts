// Tests of the faults of a service, of a network and of a store. Each one failed before its fix.
import { describe, expect, it } from 'vitest'
import {
  createHttpClient,
  memoryStore,
  restRequest,
  type Connection,
  type RestOperation,
  type Store,
} from '../src/index.js'
import { acme, fakeFetch, json, type FakeHandler } from './fake.js'
import { alice, connect, defaultHandler, errorOf, setup } from './setup.js'

const connection = { id: 'c1', tenant: 't1', connector: 'acme', meta: {} } as unknown as Connection

function client(handler: FakeHandler, extra: Partial<Parameters<typeof createHttpClient>[0]> = {}) {
  return createHttpClient({
    connector: acme(),
    connection,
    credentials: async () => ({ accessToken: 'token-secret-abc123' }),
    fetch: fakeFetch(handler).fetch,
    sleep: async () => undefined,
    ...extra,
  })
}

/** An answer whose body breaks after some bytes. */
function broken(status = 200): Response {
  let sent = false
  const body = new ReadableStream({
    pull(controller) {
      if (sent) controller.error(new TypeError('terminated'))
      else controller.enqueue(new TextEncoder().encode('{"items":['))
      sent = true
    },
  })
  return new Response(body, { status, headers: { 'content-type': 'application/json' } })
}

describe('a wait that no date can hold', () => {
  it('gives RATE_LIMITED for a very large Retry-After', async () => {
    const http = client(() => json({}, { status: 429, headers: { 'retry-after': '1e300' } }))
    const error = await errorOf(http.request({ url: '/x' }))
    expect(error.code).toBe('RATE_LIMITED')
    expect(error.details).toMatchObject({ rateLimit: { remaining: 0 } })
  })

  it('stores a token with a very large life with no expiry', async () => {
    const { biscuit, store } = setup({
      handler: call =>
        call.url.pathname === '/oauth/token'
          ? json({ access_token: 'new-token-1', refresh_token: 'r', expires_in: 1e300 })
          : defaultHandler(call),
    })
    const old = { accessToken: 'old-token-1', refreshToken: 'r1', expiresAt: '2020-01-01' }
    const made = await connect(store, { kind: 'user', userId: 'alice' }, old)
    expect(await biscuit.connections.credentials(made)).toEqual({
      accessToken: 'new-token-1',
      refreshToken: 'r',
    })
  })
})

describe('an answer that breaks', () => {
  it('is an error of the service, also with a classify function', async () => {
    const classify = () => undefined
    for (const extra of [{}, { connector: { ...acme(), classify } }]) {
      const error = await errorOf(client(() => broken(), extra).request({ url: '/x' }))
      expect(error.code).toBe('UPSTREAM')
      expect(error.message).toMatch(/^GET https:\/\/\S+\/x failed: the response ended early\.$/)
    }
  })

  it('still gives the status of a failed request', async () => {
    const http = client(() => broken(404))
    expect(await errorOf(http.request({ url: '/x' }))).toMatchObject({
      code: 'UPSTREAM',
      status: 404,
    })
  })

  it('passes an abort on', async () => {
    const stop = new AbortController()
    const http = client(() => {
      stop.abort(new Error('stopped by the caller'))
      return broken()
    })
    const error = await errorOf(http.request({ url: '/x', signal: stop.signal }))
    expect(error.code).toBeUndefined()
  })
})

describe('a refresh with a network fault', () => {
  const expired = { accessToken: 'old-token-1', refreshToken: 'r1', expiresAt: '2020-01-01' }

  it('does not end the grant when the answer of the token URL breaks', async () => {
    const { biscuit, store } = setup({
      handler: call => (call.url.pathname === '/oauth/token' ? broken() : defaultHandler(call)),
    })
    const made = await connect(store, { kind: 'user', userId: 'alice' }, expired)
    expect((await errorOf(biscuit.connections.credentials(made))).code).toBe('UPSTREAM')
    expect((await store.getConnection('t1', made.id))?.status).toBe('live')
  })

  it.each<[string, FakeHandler]>([
    [
      'the fetch of a refresh function fails',
      () => {
        throw new TypeError('fetch failed')
      },
    ],
    ['the body of an answer to a refresh function breaks', () => broken()],
  ])('does not end the grant when %s', async (_name, handler) => {
    const base = acme()
    const auth = base.auth.map(spec =>
      spec.type === 'custom'
        ? {
            ...spec,
            async refresh(context: { fetch: typeof fetch }) {
              const response = await context.fetch('https://acme.test/down')
              return (await response.json()) as { accessToken: string }
            },
          }
        : spec,
    )
    const { biscuit, store } = setup({
      connectors: [{ ...base, auth } as typeof base],
      handler,
    })
    const made = await connect(store, { meta: { authIndex: 2 } }, expired)
    const error = await errorOf(biscuit.connections.credentials(made))
    expect([error.code, error.message]).toEqual([
      'UPSTREAM',
      'The refresh of connector "acme" gave no response.',
    ])
    expect((await store.getConnection('t1', made.id))?.status).toBe('live')
  })
})

describe('a refresh function with a whole answer', () => {
  it('still reads the body, the status and the headers', async () => {
    const base = acme()
    const seen: unknown[] = []
    const auth = base.auth.map(spec =>
      spec.type === 'custom'
        ? {
            ...spec,
            async refresh(context: { fetch: typeof fetch }) {
              const response = await context.fetch('https://acme.test/token')
              seen.push(response.status, response.headers.get('x-kind'))
              return (await response.json()) as { accessToken: string }
            },
          }
        : spec,
    )
    const { biscuit, store } = setup({
      connectors: [{ ...base, auth } as typeof base],
      handler: () =>
        json({ accessToken: 'new-token-1' }, { status: 201, headers: { 'x-kind': 'a' } }),
    })
    const old = { accessToken: 'old-token-1', expiresAt: '2020-01-01' }
    const made = await connect(store, { meta: { authIndex: 2 } }, old)
    expect(await biscuit.connections.credentials(made)).toEqual({ accessToken: 'new-token-1' })
    expect(seen).toEqual([201, 'a'])
  })
})

describe('an approved action whose result cannot be stored', () => {
  it('is not marked as failed: the action ran', async () => {
    const inner = memoryStore()
    const store: Store = {
      ...inner,
      async updateApproval(tenant, id, patch) {
        if (patch.result !== undefined) throw new Error('the database is down')
        return inner.updateApproval(tenant, id, patch)
      },
    }
    const { biscuit, calls } = setup({
      store,
      now: () => new Date(),
      policy: { approveWrite: () => ({ decision: 'ask' }) } as never,
    })
    await connect(store)
    const asked = await biscuit.run('acme.messages.post', { channel: 'C1', text: 'hi' }, alice)
    if (asked.status !== 'pending') throw new Error('no approval')
    const error = await errorOf(biscuit.approvals.approve(asked.approval.id, alice))
    expect(error.message).toBe('the database is down')
    expect(calls).toHaveLength(1)
    expect((await biscuit.approvals.get(alice, asked.approval.id)).state).toBe('approved')
  })
})

describe('an input key with the name of an Object.prototype member', () => {
  it('goes to the body, as each other key with no place', () => {
    const op = { name: 'a.b.c', method: 'POST', path: '/x', params: {} } as RestOperation
    expect(restRequest(op, { constructor: 1, other: 2 }).json).toEqual({ constructor: 1, other: 2 })
  })
})
