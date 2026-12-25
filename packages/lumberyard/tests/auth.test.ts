import type { AuthContext, Connection, Credentials } from '@biscuit-ts/core'
import { harness } from '@biscuit-ts/test-support'
import { describe, expect, it } from 'vitest'
import { baseUrlOf, lumberyard, normalizeBaseUrl, tokenAuth } from '../src/index.js'
import { ACCOUNT, BASE_URL, FAKE_KB_TOKEN, ORG, lumberyardRoutes } from './fake-lumberyard.js'

const connect = async (settings: Record<string, string>, accessToken = FAKE_KB_TOKEN) => {
  const h = await harness(lumberyard, {
    connection: false,
    serviceOptions: { baseUrl: BASE_URL },
    settings,
    routes: service => void lumberyardRoutes(service),
  })
  const connection = h.biscuit.connections.createWithToken('lumberyard', {
    caller: h.caller,
    credentials: { accessToken },
  })
  return { h, connection }
}

describe('token auth', () => {
  it('connects with a pasted token, which a read of the notes proves', async () => {
    const { h, connection: pending } = await connect({ baseUrl: `${BASE_URL}/`, org: ORG })
    const connection = await pending
    expect(connection.kind).toBe('install')
    expect(connection.account).toBe(ACCOUNT)
    expect(connection.accountLabel).toBe(`Ember Workbench (${ACCOUNT})`)
    expect(connection.scopes).toEqual(['threads:read', 'documents:read'])
    expect(connection.meta).toMatchObject({ baseUrl: BASE_URL, org: ORG })
    expect(JSON.stringify(connection)).not.toContain(FAKE_KB_TOKEN)
    const [proof] = h.service.requestsTo('GET', '/api/documents')
    expect(proof?.headers.get('authorization')).toBe(`Bearer ${FAKE_KB_TOKEN}`)
    // The public index gets no token.
    const [index] = h.service.requestsTo('GET', '/api/index')
    expect(index?.headers.get('authorization')).toBeNull()
    // The new connection then reads with the same token.
    const out = (await h.run('lumberyard.threads.list', {}, { connectionId: connection.id })) as {
      data: unknown[]
    }
    expect(out.data).toHaveLength(3)
  })

  it('asks for a new token when the server does not know the token', async () => {
    const { connection } = await connect({ baseUrl: BASE_URL }, 'kb_unknown-token-of-a-test')
    const error = (await connection.catch((e: unknown) => e)) as { code?: string; message: string }
    expect(error.code).toBe('NEEDS_REAUTH')
    expect(error.message).toContain('KB_API_TOKENS')
    expect(error.message).not.toContain('kb_unknown')
  })

  it('takes baseUrl and org from the settings of the connection', async () => {
    // The connector has no settings. Each connection names its own server and team.
    const h = await harness(lumberyard, {
      connection: false,
      serviceOptions: { baseUrl: BASE_URL },
      routes: service => void lumberyardRoutes(service),
    })
    const connection = await h.biscuit.connections.createWithToken('lumberyard', {
      caller: h.caller,
      credentials: { accessToken: FAKE_KB_TOKEN },
      settings: { baseUrl: `${BASE_URL}/`, org: ORG },
    })
    expect(connection.account).toBe(ACCOUNT)
    expect(connection.meta).toMatchObject({ baseUrl: BASE_URL, org: ORG })
    const out = (await h.run('lumberyard.threads.list', {}, { connectionId: connection.id })) as {
      data: unknown[]
    }
    expect(out.data).toHaveLength(3)
  })

  it('prefers the settings of the connection to the connector settings', async () => {
    const h = await harness(lumberyard, {
      connection: false,
      serviceOptions: { baseUrl: BASE_URL },
      settings: { baseUrl: 'https://other.invalid', org: 'other-team' },
      routes: service => void lumberyardRoutes(service),
    })
    const connection = await h.biscuit.connections.createWithToken('lumberyard', {
      caller: h.caller,
      credentials: { accessToken: FAKE_KB_TOKEN },
      settings: { baseUrl: BASE_URL, org: ORG },
    })
    expect(connection.meta).toMatchObject({ baseUrl: BASE_URL, org: ORG })
  })

  it('needs the setting baseUrl', async () => {
    const { h, connection } = await connect({})
    await expect(connection).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringMatching(/set `baseUrl` to the origin/),
    })
    expect(h.service.requests).toHaveLength(0)
  })

  it('refuses a base URL with a path, a query or another scheme', () => {
    expect(normalizeBaseUrl('https://kb.example.com/')).toBe('https://kb.example.com')
    expect(normalizeBaseUrl('http://localhost:8787')).toBe('http://localhost:8787')
    for (const bad of [
      'https://kb.example.com/api',
      'https://kb.example.com/?a=1',
      'https://user:pw@kb.example.com',
      'https://user@kb.example.com',
      'https://:pw@kb.example.com',
      'https://kb.example.com/#a',
      'ftp://kb.example.com',
      'not a url',
    ]) {
      expect(() => normalizeBaseUrl(bad), bad).toThrow(/baseUrl/)
    }
  })

  describe('the answers of the server', () => {
    type Answer = Response | Error
    const identify = async (list: Answer, index: Answer, more: Partial<Credentials> = {}) => {
      const urls: string[] = []
      const context = {
        settings: { baseUrl: BASE_URL },
        fetch: async (url: string) => {
          urls.push(url)
          const answer = url.endsWith('/api/index') ? index : list
          if (answer instanceof Error) throw answer
          return answer
        },
      } as unknown as AuthContext
      const identity = await tokenAuth.identify!(context, { accessToken: FAKE_KB_TOKEN, ...more })
      return { identity, urls }
    }
    const list = () => Response.json({ data: [] })
    const index = (name: unknown) => Response.json({ name })

    it('refuses a missing token before it sends a request', async () => {
      await expect(
        identify(new Error('sent'), index('x'), { accessToken: '' }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    })

    it('says that the server did not answer, with no detail of the cause', async () => {
      await expect(identify(new Error('secret'), index('x'))).rejects.toMatchObject({
        code: 'UPSTREAM',
        message: 'Lumberyard: GET /api/documents got no response.',
      })
    })

    it.each([401, 403])('needs a new token for a %i', async status => {
      await expect(identify(new Response('', { status }), index('x'))).rejects.toMatchObject({
        code: 'NEEDS_REAUTH',
        status,
      })
    })

    it('refuses an answer that is not a list', async () => {
      const answers = [
        new Response('', { status: 500 }),
        Response.json({ data: [] }, { status: 500 }),
        new Response('<html>'),
        Response.json([]),
        Response.json({ data: {} }),
      ]
      for (const answer of answers) {
        await expect(identify(answer, index('x'))).rejects.toMatchObject({
          code: 'UPSTREAM',
          status: answer.status,
        })
      }
    })

    it('takes the base URL of the credentials before the setting', async () => {
      const extra = { baseUrl: 'https://own.test/' }
      const { identity, urls } = await identify(list(), index('Own'), { extra })
      expect(identity).toMatchObject({ account: 'own.test', accountLabel: 'Own (own.test)' })
      expect(urls).toEqual(['https://own.test/api/documents', 'https://own.test/api/index'])
    })

    it('uses the host as the label when the index gives no name', async () => {
      const indexes = [
        new Error('down'),
        new Response('no JSON'),
        Response.json({ name: 'Hidden' }, { status: 500 }),
        Response.json(null),
        index('  '),
        index(1),
      ]
      for (const answer of indexes) {
        const { identity } = await identify(list(), answer)
        expect(identity.accountLabel).toBe(ACCOUNT)
        expect(identity.meta).toStrictEqual({ baseUrl: BASE_URL })
      }
    })
  })

  it('needs the base URL of a connection', () => {
    for (const meta of [{}, { baseUrl: '' }, { baseUrl: 1 }]) {
      expect(() => baseUrlOf({ meta } as unknown as Connection)).toThrow(/no `meta.baseUrl`/)
    }
  })

  it('refuses an org setting that is not a slug', async () => {
    const { connection } = await connect({ baseUrl: BASE_URL, org: 'Not A Slug' })
    await expect(connection).rejects.toMatchObject({ code: 'CONFIG' })
  })
})
