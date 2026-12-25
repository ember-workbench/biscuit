// Tests of the small branches of the handler, the client, the adapters and the session.
import { createHmac } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { BiscuitError, type Approval, type Caller } from '@biscuit-ts/core'
import { describe, expect, it, vi } from 'vitest'
import { createClient, type BiscuitApiError } from '../src/client.js'
import { expressMiddleware, type ExpressLikeRequest } from '../src/express.js'
import { problemOf, toProblem, type BiscuitHandler, type HandlerOptions } from '../src/index.js'
import { listen, toFetchRequest, underBasePath } from '../src/node.js'
import { cookieSession, hookSession, readCookie, sameText } from '../src/session.js'
import {
  adminA,
  alice,
  API,
  call,
  callerHeader,
  PUBLIC_URL,
  rig,
  SESSION_SECRET,
} from './helpers.js'

describe('createHandler', () => {
  it('refuses each bad option with its own message', () => {
    const { handlerWith } = rig()
    const cases: [Partial<HandlerOptions>, string][] = [
      [{ publicUrl: 'app.test' }, 'absolute URL'],
      [{ publicUrl: 'data:text/plain,a' }, 'absolute URL'],
      [{ authenticate: undefined as never }, '`authenticate` must be a function'],
      [{ sessionSecret: 'x'.repeat(15) }, '16 characters or more'],
      [{ cors: { origins: ['*'] } }, '"*" is not an origin'],
    ]
    for (const [options, text] of cases) expect(() => handlerWith(options)).toThrow(text)
    expect(handlerWith({ basePath: '//api/v1/' }).basePath).toBe('/api/v1')
    expect(handlerWith({ basePath: '/' }).basePath).toBe('')
    expect(handlerWith({}).maxBodyBytes).toBe(5 * 1024 * 1024)
  })

  it('serves the routes with an empty base path', async () => {
    const handler = rig().handlerWith({ basePath: '/' })
    expect((await handler(new Request(`${PUBLIC_URL}/health`))).status).toBe(200)
    expect((await handler(new Request(PUBLIC_URL))).status).toBe(404)
  })

  it('answers 404 outside the base path and at the base path', async () => {
    const { handler } = rig()
    for (const path of ['/biscuits/health', '/biscuit', '/']) {
      expect((await call(handler, 'GET', `${PUBLIC_URL}${path}`)).body.detail).toBe(
        'No such route.',
      )
    }
  })

  it('gives the hook the request, and the route when it is known', async () => {
    const seen: unknown[] = []
    const { handlerWith } = rig()
    const onError = vi.fn((_error: unknown, context: { route?: string }) => {
      seen.push('route' in context ? context.route : 'none')
      throw new Error('the hook fails')
    })
    const authenticate = (): never => {
      throw new Error('db down')
    }
    const handler = handlerWith({ onError, authenticate, mcp: 5 as never })
    expect((await call(handler, 'GET', '/connectors')).status).toBe(500)
    expect((await call(handler, 'GET', '/none')).status).toBe(404)
    const request = new Request(`${API}/health`)
    Object.defineProperty(request, 'url', { value: 'not a URL' })
    expect((await handler(request)).status).toBe(500)
    expect(seen).toEqual(['listConnectors', 'none'])
  })

  it('refuses a body whose declared length is over the limit, before it reads it', async () => {
    const handler = rig().handlerWith({ maxBodyBytes: 100, mcp: true })
    for (const path of ['/query', '/mcp']) {
      const out = await call(handler, 'POST', path, {
        as: alice,
        body: {},
        headers: { 'content-length': '101' },
      })
      expect(out.status).toBe(413)
    }
    const wrong = await call(handler, 'POST', '/query', {
      as: alice,
      body: { text: 'x'.repeat(200) },
      headers: { 'content-length': '2' },
    })
    expect(wrong.status).toBe(413)
  })

  it('needs a JSON content type for a body', async () => {
    const { handler } = rig()
    const status = async (type: string, raw = '{}'): Promise<number> =>
      (
        await call(handler, 'POST', '/actions/acme.echo/run', {
          as: alice,
          raw,
          headers: { 'content-type': type },
        })
      ).status
    expect(await status('')).toBe(415)
    expect(await status('text/plain')).toBe(415)
    expect(await status('application/problem+json; charset=utf-8', '{')).toBe(400)
    // The answer of the policy, so the body was read.
    expect(await status(' Application/JSON ;x', '{"input":{}}')).not.toBe(415)
  })

  it('gives at most 50 issues of a body', async () => {
    const { handler } = rig()
    const body = { filters: Array.from({ length: 80 }, () => 5), sort: Array(80).fill(5) }
    const out = await call(handler, 'POST', '/query', { as: alice, body })
    expect(out.status).toBe(400)
    expect(out.body.errors.length).toBeLessThanOrEqual(50)
    const none = await call(handler, 'POST', '/query', { as: alice })
    expect(none.body.detail).toBe('The request needs a JSON body.')
  })

  it('reads the limit and the cursor of the actions', async () => {
    const { handler } = rig()
    const list = async (query: string) => call(handler, 'GET', `/actions?${query}`, { as: alice })
    expect((await list('limit=&cursor=&connector=&search=&risk=')).body).toMatchObject({
      total: 11,
    })
    for (const query of ['limit=0', 'limit=201', 'limit=1.5', 'cursor=-1', 'cursor=1234567890']) {
      expect((await list(query)).status, query).toBe(400)
    }
    expect((await list('limit=11')).body.cursor).toBeUndefined()
    expect((await list('limit=10')).body.cursor).toBe('10')
    expect((await list('limit=200&cursor=10')).body.actions).toHaveLength(1)
    expect((await list('cursor=11')).body.actions).toEqual([])
    expect((await list('risk=odd')).body.errors).toEqual([
      { path: '/risk', message: 'Must be one of: read, write, destructive, public.' },
    ])
  })

  it('does not count a removed connection', async () => {
    const { handler, connect, biscuit } = rig()
    const connection = await connect(alice)
    const list = vi.spyOn(biscuit.connections, 'list')
    list.mockResolvedValue([connection, { ...connection, id: 'b', status: 'removed' }])
    const out = await call(handler, 'GET', '/connectors', { as: alice })
    expect(out.body.connectors[0].connections).toBe(1)
    expect(out.body.connectors[1].connections).toBe(0)
  })

  it('leaves out the description and the shared name that a connector does not have', async () => {
    const { handler, biscuit } = rig()
    const connector = biscuit.connectors.get('chat')!
    const { description: _description, ...rest } = connector
    const types = [{ name: 'message', title: 'Message' }]
    ;(biscuit.connectors as Map<string, unknown>).set('chat', { ...rest, types })
    const acme = { ...biscuit.connectors.get('acme')!, description: 'The issues.' }
    ;(biscuit.connectors as Map<string, unknown>).set('acme', acme)
    const out = await call(handler, 'GET', '/connectors', { as: alice })
    expect(out.body.connectors[0].description).toBe('The issues.')
    expect(out.body.connectors[1]).not.toHaveProperty('description')
    expect(out.body.connectors[1].nativeTypes).toEqual(types)
  })

  it('says when an install has no flow of its own', async () => {
    const { handler, biscuit } = rig()
    const connector = biscuit.connectors.get('acme')!
    const auth = connector.auth.map(spec => ({ ...spec, startUrl: undefined }))
    ;(biscuit.connectors as Map<string, unknown>).set('acme', { ...connector, auth })
    const out = await call(handler, 'GET', '/connectors', { as: alice })
    const flows = (out.body.connectors[0].auth as { type: string; flow: string }[]).map(item => [
      item.type,
      item.flow,
    ])
    expect(new Map(flows as [string, string][]).get('custom')).toBe('none')
  })
})

describe('who can see an approval', () => {
  const approvalOf = (caller: Caller): Approval =>
    ({ id: 'a1', state: 'pending', caller }) as unknown as Approval

  it.each<[string, Caller, Caller, boolean]>([
    ['the same user', { tenant: 't', userId: 'u' }, { tenant: 't', userId: 'u' }, true],
    ['another user', { tenant: 't', userId: 'u' }, { tenant: 't', userId: 'v' }, false],
    [
      'the same agent of another user',
      { tenant: 't', userId: 'u', agent: 'a' },
      { tenant: 't', agent: 'a' },
      false,
    ],
    ['the same agent', { tenant: 't', agent: 'a' }, { tenant: 't', agent: 'a' }, true],
    ['another agent', { tenant: 't', agent: 'a' }, { tenant: 't', agent: 'b' }, false],
    ['no user and no agent', { tenant: 't' }, { tenant: 't' }, false],
  ])('%s', async (_name, owner, caller, visible) => {
    const { handlerWith, biscuit } = rig()
    vi.spyOn(biscuit.approvals, 'list').mockResolvedValue([approvalOf(owner)])
    const handler = handlerWith({ authenticate: () => caller })
    const response = await handler(new Request(`${API}/approvals`))
    const { approvals } = (await response.json()) as { approvals: unknown[] }
    expect(approvals).toHaveLength(visible ? 1 : 0)
  })

  it('takes only `true` from the hooks', async () => {
    const made = rig({
      canApprove: () => 'yes' as never,
      canManageConnections: () => 1 as never,
      canSetConnectionSettings: () => ({}) as never,
    })
    vi.spyOn(made.biscuit.approvals, 'get').mockResolvedValue(approvalOf(alice))
    const approve = await call(made.handler, 'POST', '/approvals/a1/approve', { as: alice })
    expect(approve.status).toBe(403)
    const hidden = await call(made.handler, 'POST', '/approvals/a1/approve', { as: adminA })
    expect([hidden.status, hidden.body.detail]).toEqual([404, 'No approval "a1".'])
    const start = await call(made.handler, 'POST', '/connections/acme/start', { as: alice })
    expect(start.status).toBe(403)
    const settings = await call(
      made.handlerWith({ canManageConnections: () => true }),
      'POST',
      '/connections/acme/start',
      { as: alice, body: { settings: { a: 1 } } },
    )
    expect(settings.body.detail).toBe('This caller cannot send settings for a connection.')
  })
})

describe('the origin headers', () => {
  const origin = 'https://app.example.com'
  const preflight = async (cors: Partial<HandlerOptions['cors'] & object>): Promise<Headers> => {
    const handler = rig().handlerWith({ cors: { origins: [`${origin}/path`], ...cors } })
    const request = new Request(`${API}/query`, { method: 'OPTIONS', headers: { origin } })
    return (await handler(request)).headers
  }

  it('has default values, and takes other ones', async () => {
    const usual = await preflight({})
    expect(usual.get('access-control-allow-credentials')).toBe('true')
    expect(usual.get('access-control-allow-headers')).toBe('authorization, content-type')
    expect(usual.get('access-control-max-age')).toBe('600')
    expect(usual.get('allow')).toBe('POST, OPTIONS')
    expect(usual.get('vary')).toBe('Origin')
    const own = await preflight({ credentials: false, allowHeaders: ['x-a', 'x-b'], maxAge: 0 })
    expect(own.get('access-control-allow-credentials')).toBeNull()
    expect(own.get('access-control-allow-headers')).toBe('x-a, x-b')
    expect(own.get('access-control-max-age')).toBe('0')
  })

  it('sends no preflight headers with a usual answer', async () => {
    const handler = rig().handlerWith({ cors: { origins: [origin] } })
    const { headers } = await handler(new Request(`${API}/health`, { headers: { origin } }))
    expect(headers.get('access-control-allow-origin')).toBe(origin)
    expect(headers.get('access-control-allow-methods')).toBeNull()
  })
})

describe('the default session', () => {
  const at = new Date('2026-12-11T00:00:00.000Z')
  const session = cookieSession({ secret: SESSION_SECRET, secure: false, now: () => at })
  const signed = (body: string): string => {
    const mac = createHmac('sha256', `biscuit-oauth-session:${SESSION_SECRET}`)
    return `${body}.${mac.update(`acme.${body}`).digest('base64url')}`
  }
  const check = (value: string, caller: Caller | null = null): Promise<string> =>
    session.check(
      new Request(API, { headers: { cookie: `a=1; biscuit-oauth-acme=${value}` } }),
      'acme',
      'state-1',
      caller,
    )
  const payload = (value: unknown): string =>
    signed(Buffer.from(JSON.stringify(value)).toString('base64url'))
  const good = { s: 'state-1', t: 'org-a', e: at.getTime() / 1000 }

  it('accepts a signed cookie until its last second', async () => {
    expect(await check(payload(good))).toBe('ok')
    expect(await check(payload({ ...good, e: good.e - 1 }))).toBe('missing')
    expect(await check(payload({ ...good, s: 'state-2' }))).toBe('mismatch')
  })

  it('compares the tenant and the user of the caller', async () => {
    expect(await check(payload(good), { tenant: 'org-a' })).toBe('ok')
    expect(await check(payload(good), { tenant: 'org-b' })).toBe('mismatch')
    expect(await check(payload(good), { tenant: 'org-a', userId: 'alice' })).toBe('mismatch')
    expect(await check(payload({ ...good, u: 'alice' }), alice)).toBe('ok')
  })

  it('refuses a cookie with another shape', async () => {
    const [body, mac] = payload(good).split('.')
    for (const value of [
      '',
      'one',
      `${body}.${mac}.more`,
      `${body}.%%%`,
      `${body}x.${mac}`,
      signed('%%%'),
      signed(Buffer.from('{').toString('base64url')),
      payload([good]),
      payload({ ...good, s: 5 }),
      payload({ ...good, t: 5 }),
      payload({ ...good, e: 'x' }),
    ]) {
      expect(await check(value), value).toBe('missing')
    }
    const none = new Request(API)
    expect(await session.check(none, 'acme', 'state-1', null)).toBe('missing')
  })

  it('writes a cookie that it can read, with and with no user', async () => {
    for (const caller of [alice, { tenant: 'org-a' }]) {
      const [cookie] = await session.save(new Request(API), {
        connector: 'acme',
        state: 'state-1',
        caller,
      })
      expect(cookie).toMatch(/; Max-Age=600; Path=\/; HttpOnly; SameSite=Lax$/)
      expect(await check(cookie!.split(';')[0]!.split('=')[1]!, caller)).toBe('ok')
    }
    const long = { connector: 'acme', state: 's'.repeat(4000), caller: alice }
    await expect(session.save(new Request(API), long)).rejects.toThrow('too long for a cookie')
  })

  it('uses the time of the system by default', async () => {
    const own = cookieSession({ secret: SESSION_SECRET, secure: true })
    const [cookie] = await own.save(new Request(API), {
      connector: 'a.b',
      state: 's',
      caller: alice,
    })
    const request = new Request(API, { headers: { cookie: cookie!.split(';')[0]! } })
    expect(cookie).toMatch(/^__Host-biscuit-oauth-a_b=/)
    expect(await own.check(request, 'a.b', 's', alice)).toBe('ok')
  })

  it('reads one cookie by its exact name', () => {
    const request = new Request(API, { headers: { cookie: '=x; ab=1;  a = 2=3 ; a=4' } })
    expect(readCookie(request, 'a')).toBe('2=3')
    expect(readCookie(request, 'b')).toBeUndefined()
  })

  it('compares texts of each length', () => {
    expect(sameText('', '')).toBe(true)
    expect(sameText('abc', 'abc')).toBe(true)
    for (const [a, b] of [
      ['abc', 'abd'],
      ['abc', ''],
      ['', 'abc'],
      ['aa', 'a'],
      ['a', 'aa'],
    ] as const) {
      expect(sameText(a, b)).toBe(false)
    }
  })

  it('takes hooks that return nothing', async () => {
    const hooks = hookSession({ save: () => undefined, load: () => 'state-1' })
    const request = new Request(API)
    const entry = { connector: 'acme', state: 'state-1', caller: alice }
    expect(await hooks.save(request, entry)).toEqual([])
    expect(await hooks.clear(request, 'acme')).toEqual([])
    expect(await hooks.check(request, 'acme', 'state-1', null)).toBe('ok')
    expect(await hooks.check(request, 'acme', 'state-2', null)).toBe('mismatch')
    const empty = hookSession({ save: () => undefined, load: () => '' })
    expect(await empty.check(request, 'acme', '', null)).toBe('missing')
  })
})

describe('problems', () => {
  it('leaves out each part that the error does not have', () => {
    expect(problemOf('CSRF')).toEqual({
      type: 'https://ember-workbench.dev/biscuit/problems/csrf',
      title: 'Origin not allowed',
      status: 403,
      code: 'CSRF',
    })
    const of = (code: 'INVALID_INPUT' | 'RATE_LIMITED' | 'UPSTREAM', details?: unknown) =>
      toProblem(new BiscuitError(code, 'x', details === undefined ? {} : ({ details } as never)))
    for (const details of [undefined, 'text', { errors: 'text' }, { errors: [{}, 5] }]) {
      expect(of('INVALID_INPUT', details).problem).not.toHaveProperty('errors')
    }
    expect(of('INVALID_INPUT', { errors: [{ message: 'm', path: 5 }] }).problem.errors).toEqual([
      { path: '', message: 'm' },
    ])
    expect(of('UPSTREAM', { errors: [{ message: 'm' }] }).problem).not.toHaveProperty('errors')
    expect(of('UPSTREAM').problem).not.toHaveProperty('upstreamStatus')
    expect(of('RATE_LIMITED', { rateLimit: 5 }).problem).not.toHaveProperty('rateLimit')
    const odd = of('RATE_LIMITED', { rateLimit: { limit: 5, remaining: 'x', resetAt: 'soon' } })
    expect(odd.problem.rateLimit).toEqual({ limit: 5, resetAt: 'soon' })
    expect(odd.headers).toEqual({})
    const past = of('RATE_LIMITED', { rateLimit: { resetAt: '2020-01-01T00:00:00.000Z' } })
    expect(past.headers).toEqual({ 'retry-after': '0' })
    expect(of('RATE_LIMITED', { rateLimit: {} })).toMatchObject({
      problem: { rateLimit: {} },
      headers: {},
    })
  })
})

describe('createClient', () => {
  const answering = (...answers: Response[]) => {
    const requests: [string, RequestInit | undefined][] = []
    const send = (async (url: string, init?: RequestInit) => {
      requests.push([url, init])
      return answers.shift() ?? Response.json({})
    }) as typeof fetch
    return { requests, client: createClient({ baseUrl: 'https://a.test/b//', fetch: send }) }
  }

  it('sends only the values that the caller gives', async () => {
    const { client, requests } = answering()
    await client.actions.list({ search: '', limit: 0 })
    await client.actions.list()
    await client.actions.run('a b')
    await client.actions.run('a', null, { connectionId: 'c1' })
    await client.approvals.reject('x')
    await client.approvals.reject('x', '')
    await client.webhooks.deliver('acme', { body: 'raw' })
    expect(requests.map(([url, init]) => [url, init?.body])).toEqual([
      ['https://a.test/b/actions?limit=0', undefined],
      ['https://a.test/b/actions', undefined],
      ['https://a.test/b/actions/a%20b/run', '{}'],
      ['https://a.test/b/actions/a/run', '{"input":null,"connectionId":"c1"}'],
      ['https://a.test/b/approvals/x/reject', '{}'],
      ['https://a.test/b/approvals/x/reject', '{"reason":""}'],
      ['https://a.test/b/webhooks/acme', 'raw'],
    ])
    expect(requests[0]![1]).toEqual({ method: 'GET', headers: { accept: 'application/json' } })
    expect(requests[6]![1]).toEqual({ method: 'POST', headers: {}, body: 'raw' })
  })

  it('gives undefined for an absent record only', async () => {
    const problem = (code: string, status: number): Response =>
      Response.json({ code, title: 'T' }, { status })
    const { client } = answering(problem('NOT_FOUND', 404), problem('REFUSED', 403))
    const ref = { connector: 'a', type: 'b', id: 'c' }
    expect(await client.records.get(ref)).toBeUndefined()
    await expect(client.records.get(ref)).rejects.toMatchObject({ code: 'REFUSED', message: 'T' })
  })

  it('has the code UNKNOWN for an answer that is only like a problem', async () => {
    for (const body of ['null', '{"code":"A"}', '{"title":"B"}', '5']) {
      const { client } = answering(new Response(body, { status: 500 }))
      const error = (await client.health().catch((caught: unknown) => caught)) as BiscuitApiError
      expect([error.code, error.message]).toEqual([
        'UNKNOWN',
        'The request failed with status 500.',
      ])
      expect('problem' in error && error.problem).toBeFalsy()
    }
  })

  it('uses the global fetch by default', async () => {
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ status: 'ok' }))
    try {
      expect(await createClient({ baseUrl: 'https://a.test' }).health()).toEqual({ status: 'ok' })
      expect(send).toHaveBeenCalledOnce()
    } finally {
      send.mockRestore()
    }
  })
})

describe('the Node adapters', () => {
  const incoming = (parts: object): IncomingMessage =>
    ({ headers: {}, ...parts }) as unknown as IncomingMessage

  it('builds a request from few facts', () => {
    const plain = toFetchRequest(incoming({}), Buffer.from('x'))
    expect([plain.method, plain.url, plain.body]).toEqual(['GET', 'http://localhost/', null])
    const full = toFetchRequest(
      incoming({
        method: 'post',
        url: '/a',
        originalUrl: '/biscuit/a?b=1',
        socket: { encrypted: true },
        headers: { host: 'x.test', ':path': '/', none: undefined, 'x-a': ['1', '2'], 'x-b': 'c' },
      }),
      Buffer.from('x'),
    )
    expect([full.method, full.url]).toEqual(['POST', 'https://x.test/biscuit/a?b=1'])
    expect(Object.fromEntries(full.headers)).toMatchObject({ 'x-a': '1, 2', 'x-b': 'c' })
    expect(full.headers.has('none')).toBe(false)
    expect(full.body).not.toBeNull()
    expect(toFetchRequest(incoming({ method: 'POST' }), Buffer.alloc(0)).body).toBeNull()
    expect(toFetchRequest(incoming({ method: 'POST' }), undefined).body).toBeNull()
    expect(toFetchRequest(incoming({ method: 'HEAD' }), Buffer.from('x')).body).toBeNull()
  })

  it('knows the paths under the base path', () => {
    const at = (basePath: string, url: string): boolean =>
      underBasePath({ basePath } as BiscuitHandler, url)
    expect(at('', '/a')).toBe(true)
    expect(at('/b', '/b?x')).toBe(true)
    expect(at('/b', '/b/c')).toBe(true)
    expect(at('/b', '/bc')).toBe(false)
  })

  it('closes a server one time, and writes an IPv6 host in brackets', async () => {
    const running = await listen(rig().handler)
    await running.close()
    await expect(running.close()).rejects.toThrow()
    const six = await listen(rig().handler, { hostname: '::1' }).catch(() => undefined)
    if (six) {
      expect(six.url).toBe(`http://[::1]:${six.port}`)
      await six.close()
    }
  })

  /** Sends one request through the middleware, after `prepare` changed the Node request. */
  async function through(
    prepare: (request: ExpressLikeRequest) => void,
    init: RequestInit = {},
    path = '/biscuit/actions/acme.echo/run',
    maxBodyBytes = 1000,
  ): Promise<{ status: number; text: string; sent: string | undefined }> {
    let sent: string | undefined
    const answer = async (request: Request): Promise<Response> => {
      sent = request.body ? await request.text() : undefined
      return new Response('done')
    }
    const handler = Object.assign(answer, { basePath: '/biscuit', maxBodyBytes })
    const middleware = expressMiddleware(handler)
    const server = createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        prepare(request)
        middleware(request, response, error => {
          response.statusCode = 500
          response.end(String(error))
        })
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: callerHeader(alice),
        ...init,
      })
      return { status: response.status, text: await response.text(), sent }
    } finally {
      server.closeAllConnections()
      server.close()
    }
  }

  it('takes the bytes that a parser kept', async () => {
    const with_ = (parts: object) => (request: ExpressLikeRequest) =>
      void Object.assign(request, { _body: true }, parts)
    expect((await through(with_({ rawBody: new Uint8Array([97]) }))).sent).toBe('a')
    expect((await through(with_({ rawBody: 'raw', body: 'no' }))).sent).toBe('raw')
    expect((await through(with_({ body: 'text' }))).sent).toBe('text')
    expect((await through(with_({ body: Buffer.from('bytes') }))).sent).toBe('bytes')
    expect((await through(with_({ body: { a: 1 } }))).sent).toBe('{"a":1}')
    expect((await through(with_({ body: null }))).sent).toBeUndefined()
    expect((await through(with_({}))).sent).toBeUndefined()
  })

  it('drops the empty object of a parser only when the request had no body', async () => {
    const empty = (request: ExpressLikeRequest): void => {
      request.body = {}
      delete request.headers['content-length']
    }
    expect((await through(empty)).sent).toBeUndefined()
    const init = { body: '{}' }
    expect((await through(request => void (request.body = {}), init)).sent).toBe('{}')
  })

  it('refuses kept bytes over the limit and a webhook that a parser read', async () => {
    const large = await through(request => void (request.rawBody = 'x'.repeat(1001)))
    expect([large.status, JSON.parse(large.text).code]).toEqual([413, 'PAYLOAD_TOO_LARGE'])
    const lost = await through(request => void (request.body = {}), {}, '/biscuit/webhooks/acme')
    expect(JSON.parse(lost.text).code).toBe('CONFIG')
  })

  it('gives another error to next', async () => {
    const out = await through(request => void (request.headers.host = 'a b<>'))
    expect(out.status).toBe(500)
    expect(out.text).toContain('Invalid URL')
  })
})
