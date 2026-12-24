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
