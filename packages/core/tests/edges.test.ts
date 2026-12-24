// Tests of the small branches of the runtime, the HTTP client, the operations and the store.
import { describe, expect, it, vi } from 'vitest'
import {
  BiscuitError,
  createBiscuit,
  createHttpClient,
  defineAction,
  defineConnector,
  findMentions,
  graphqlAction,
  linkRecords,
  memoryStore,
  paginate,
  personKeyRef,
  restRequest,
  schemaIssues,
  type Action,
  type ActionContext,
  type Connection,
  type Connector,
  type GraphqlOperation,
  type HttpRequest,
  type Link,
  type OAuth2Spec,
  type RecordRef,
  type RestOperation,
  type Store,
} from '../src/index.js'
import { signState, verifyState } from '../src/state.js'
import { errorMessage, getPath, isoTime, redact, secretValues } from '../src/util.js'
import {
  acme,
  BASE,
  chat,
  fakeFetch,
  issueRecord,
  json,
  secrets,
  type FakeHandler,
} from './fake.js'
import {
  alice,
  bob,
  connect,
  defaultHandler,
  errorOf,
  mallory,
  setup,
  STATE_SECRET,
} from './setup.js'

type Doc = Record<string, unknown>
const NOW = Date.parse('2026-12-11T00:00:00.000Z')
const base = acme()
const oauth = base.auth[0] as OAuth2Spec
/** The fake connector with other parts of its OAuth auth. */
const withOauth = (changes: Partial<OAuth2Spec> & Doc): Connector =>
  acme({ auth: [{ ...oauth, ...changes }, ...base.auth.slice(1)] })

describe('createBiscuit', () => {
  it('refuses two connectors with one id, and a time to live that is no number', () => {
    const make = (options: Doc) => () =>
      createBiscuit({ connectors: [base], store: memoryStore(), secrets, ...options })
    expect(make({ connectors: [base, acme()] })).toThrow('Duplicate connector "acme".')
    expect(make({ approvalTtlSeconds: '5' })).toThrow('approvalTtlSeconds must be a number.')
    expect(make({ approvalTtlSeconds: 5 })).not.toThrow()
  })

  it('uses the global fetch and the clock of the system by default', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ id: '1' }))
    try {
      const store = memoryStore()
      const biscuit = createBiscuit({ connectors: [base], store, secrets })
      await connect(store)
      const run = await biscuit.run('acme.issues.get', { id: '1' }, alice)
      expect(run).toEqual({ status: 'done', output: { id: '1' } })
      expect(fetched).toHaveBeenCalledOnce()
    } finally {
      fetched.mockRestore()
    }
  })

  it('filters the actions by the connector, the risk and each word', () => {
    const { biscuit } = setup()
    const names = (filter: object): string[] => biscuit.actions(filter).map(item => item.name)
    expect(names({ connector: 'chat' })).toEqual([])
    expect(names({ risk: 'destructive' })).toEqual(['acme.issues.delete'])
    expect(names({ search: '  ISSUES  close ' })).toEqual(['acme.issues.close'])
    expect(names({ search: 'issues nothing' })).toEqual([])
    expect(names({})).toHaveLength(names({ connector: 'acme' }).length)
    expect(biscuit.actions()[0]).not.toHaveProperty('run')
    expect(biscuit.actions()[0]).toBe(biscuit.actions()[0])
  })

  it('refuses settings of a connection that are no small JSON object', async () => {
    const { biscuit } = setup()
    const loop: Doc = {}
    loop.self = loop
    const start = (settings: unknown): Promise<unknown> =>
      errorOf(
        biscuit.connections.start('acme', {
          caller: alice,
          redirectUri: 'https://app.test/cb',
          settings: settings as never,
        }),
      ).then(error => error.message)
    for (const bad of ['text', [], loop, null]) {
      expect(await start(bad)).toBe('settings must be a plain JSON object.')
    }
    expect(await start({ a: 'x'.repeat(2000) })).toContain('longer than 2000 characters')
  })
})

describe('the connection of a run', () => {
  it('refuses a named connection that is removed or that needs a new grant', async () => {
    const { biscuit, store } = setup()
    const fail = async (status: Connection['status']) => {
      const made = await connect(store, { status })
      return errorOf(biscuit.run('acme.issues.get', { id: '1' }, alice, { connectionId: made.id }))
    }
    expect((await fail('removed')).message).toMatch(/^Connection \S+ was removed\.$/)
    expect((await fail('needs-reauth')).code).toBe('NEEDS_REAUTH')
  })

  it('takes a user connection that works before one that needs a new grant', async () => {
    const { biscuit, store } = setup()
    const mine = { kind: 'user', userId: 'alice' } as const
    await connect(store, { ...mine, account: 'a', status: 'needs-reauth' })
    const error = await errorOf(biscuit.run('acme.issues.get', { id: '1' }, alice))
    expect(error.code).toBe('NEEDS_REAUTH')
    await connect(store, { ...mine, account: 'b' })
    expect((await biscuit.run('acme.issues.get', { id: '1' }, alice)).status).toBe('done')
  })

  it('marks the connection when an action finds a lost grant itself', async () => {
    const lost = defineAction({
      name: 'acme.own.check',
      connector: 'acme',
      title: 'Check',
      description: 'Finds a lost grant.',
      risk: 'read',
      input: { type: 'object' },
      run: async () => {
        throw new BiscuitError('NEEDS_REAUTH', 'lost')
      },
    })
    const { biscuit, store } = setup({ connectors: [acme({ actions: [lost] })] })
    const made = await connect(store)
    expect((await errorOf(biscuit.run('acme.own.check', undefined, alice))).message).toBe('lost')
    expect((await store.getConnection('t1', made.id))?.status).toBe('needs-reauth')
  })
})

describe('credentials', () => {
  const user = { kind: 'user', userId: 'alice' } as const
  const old = { accessToken: 'old-token-1', refreshToken: 'r-token-1', expiresAt: '2020-01-01' }

  it('need a new grant when the connection has none', async () => {
    const { biscuit, store } = setup()
    const made = await connect(store, user)
    vi.spyOn(store, 'getCredentials').mockResolvedValue(undefined)
    const error = await errorOf(biscuit.connections.credentials(made))
    expect(error.message).toContain('it has no credentials.')
    expect(error.details).toEqual({ connectionId: made.id, connector: 'acme' })
  })

  it('come from a form body, and a connection that works again is live', async () => {
    const handler: FakeHandler = () => new Response('access_token=form-token&token_type=x')
    const { biscuit, store } = setup({ handler })
    const made = await connect(store, { ...user, status: 'needs-reauth' }, old)
    expect(await biscuit.connections.credentials(made)).toEqual({
      accessToken: 'form-token',
      tokenType: 'x',
      refreshToken: 'r-token-1',
    })
    expect((await store.getConnection('t1', made.id))?.status).toBe('live')
  })

  it.each<[string, Response, string, string]>([
    ['a 400 with no code', json({}, { status: 400 }), 'NEEDS_REAUTH', '(unknown_error)'],
    ['a 200 with an error', json({ error: 'a b<c>' }), 'NEEDS_REAUTH', '(a_b_c_)'],
    ['a 200 with ok false', json({ ok: false }), 'NEEDS_REAUTH', '(unknown_error)'],
    ['a 429', json({}, { status: 429 }), 'UPSTREAM', 'token refresh of connector "acme" failed'],
    ['no access token', json([1]), 'UPSTREAM', 'no access token'],
  ])('answer for %s', async (_name, response, code, text) => {
    const { biscuit, store } = setup({ handler: () => response.clone() })
    const made = await connect(store, user, old)
    const error = await errorOf(biscuit.connections.credentials(made))
    expect([error.code, error.message]).toEqual([code, expect.stringContaining(text)])
    const status = (await store.getConnection('t1', made.id))?.status
    expect(status).toBe(code === 'NEEDS_REAUTH' ? 'needs-reauth' : 'live')
  })

  it('end the grant for a 4xx of a refresh function and for its own error', async () => {
    const refreshing = async (thrown: unknown) => {
      const refresh = async (): Promise<never> => {
        throw thrown
      }
      const { biscuit, store } = setup({ connectors: [withOauth({ refresh })] })
      const made = await connect(store, user, old)
      const error = await errorOf(biscuit.connections.credentials(made))
      return [error.code, (await store.getConnection('t1', made.id))?.status]
    }
    const upstream = (status?: number): BiscuitError =>
      new BiscuitError('UPSTREAM', 'x', status === undefined ? {} : { status })
    expect(await refreshing(upstream(403))).toEqual(['NEEDS_REAUTH', 'needs-reauth'])
    expect(await refreshing(new Error('odd'))).toEqual(['NEEDS_REAUTH', 'needs-reauth'])
    expect(await refreshing(upstream(429))).toEqual(['UPSTREAM', 'live'])
    expect(await refreshing(upstream(500))).toEqual(['UPSTREAM', 'live'])
    expect(await refreshing(upstream())).toEqual(['UPSTREAM', 'live'])
    expect(await refreshing(new BiscuitError('CONFIG', 'x'))).toEqual(['CONFIG', 'live'])
  })

  it('are sent as JSON, with no client secret when the auth has none', async () => {
    const connector = withOauth({ tokenRequest: 'json', secrets: ['clientId'] })
    const { biscuit, store, calls } = setup({
      connectors: [connector],
      handler: () => json({ access_token: 'json-token' }),
    })
    await biscuit.connections.credentials(await connect(store, user, old))
    expect(calls[0]!.headers.get('content-type')).toBe('application/json')
    expect(calls[0]!.body).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'r-token-1',
      client_id: 'client-id-1',
    })
    const basic = setup({
      connectors: [withOauth({ clientAuth: 'basic', secrets: ['clientId'] })],
      handler: () => json({ access_token: 'basic-token' }),
    })
    await basic.biscuit.connections.credentials(await connect(basic.store, user, old))
    const header = basic.calls[0]!.headers.get('authorization')
    expect(header).toBe(`Basic ${Buffer.from('client-id-1:').toString('base64')}`)
  })
})

describe('approvals', () => {
  const asking = async (changes: object = {}) => {
    const policy = { approveWrite: () => ({ decision: 'ask' }) } as never
    const made = setup({ policy, ...changes })
    const [known] = await made.store.listConnections('t1')
    const connection = known ?? (await connect(made.store))
    const input = { channel: 'C1', text: 'hi' }
    const asked = await made.biscuit.run('acme.messages.post', input, alice)
    if (asked.status !== 'pending') throw new Error('no approval')
    return { ...made, connection, approval: asked.approval }
  }

  it('fail when the connection changed after the question', async () => {
    const cases: [Partial<Connection> | undefined, string][] = [
      [undefined, 'is gone'],
      [{ status: 'removed' }, 'is gone'],
      [{ tenant: 't2' }, 'is gone'],
      [{ connector: 'chat' }, 'cannot run acme.messages.post'],
      [{ status: 'needs-reauth' }, 'connect it again.'],
    ]
    for (const [changes, text] of cases) {
      const { biscuit, store, connection, approval, calls } = await asking()
      const now = changes && { ...connection, ...changes }
      vi.spyOn(store, 'getConnection').mockResolvedValue(now)
      const done = await biscuit.approvals.approve(approval.id, { tenant: 't1' })
      expect([done.state, done.decidedBy]).toEqual(['failed', undefined])
      expect(done.error).toContain(text)
      expect(calls).toHaveLength(0)
    }
  })

  it('refuse a second decision, also at the same time', async () => {
    const { biscuit, approval, store } = await asking()
    const { approvals } = biscuit
    const both = await Promise.allSettled([
      approvals.approve(approval.id, alice),
      approvals.approve(approval.id, bob),
      approvals.reject(approval.id, bob),
    ])
    expect(both.filter(item => item.status === 'fulfilled')).toHaveLength(1)
    const texts = both.flatMap(item =>
      item.status === 'rejected' ? [(item.reason as Error).message] : [],
    )
    expect(texts[0]).toBe(`Approval ${approval.id} is being decided.`)
    const again = await asking({ store })
    await store.claimDelivery('biscuit.approval', `t1:${again.approval.id}`)
    for (const decide of [again.biscuit.approvals.approve, again.biscuit.approvals.reject]) {
      const error = await errorOf(decide(again.approval.id, bob))
      expect(error.message).toBe(`Approval ${again.approval.id} was decided already.`)
    }
  })

  it('keep a rejection with no user and no reason, and cut a long reason', async () => {
    const { biscuit, approval } = await asking()
    const plain = await biscuit.approvals.reject(approval.id, { tenant: 't1' })
    expect(plain).not.toHaveProperty('decidedBy')
    expect(plain).not.toHaveProperty('error')
    const long = await asking()
    const reject = long.biscuit.approvals.reject(long.approval.id, bob, 'x'.repeat(600))
    expect((await reject).error).toHaveLength(500)
  })

  it('show the error of the store when no decision explains it', async () => {
    const { biscuit, approval, store } = await asking()
    vi.spyOn(store, 'updateApproval').mockRejectedValue(new Error('down'))
    expect((await errorOf(biscuit.approvals.reject(approval.id, bob))).message).toBe('down')
    vi.spyOn(store, 'getApproval').mockRejectedValue(new Error('down too'))
    expect((await errorOf(biscuit.approvals.get(alice, approval.id))).message).toBe('down too')
  })

  it('leave out what a store gives of another tenant', async () => {
    const { biscuit, approval, store } = await asking()
    const foreign = { ...approval, tenant: 't2' }
    vi.spyOn(store, 'listApprovals').mockResolvedValue([foreign, approval])
    expect(await biscuit.approvals.list(alice)).toEqual([approval])
    vi.spyOn(store, 'getApproval').mockResolvedValue(foreign)
    expect((await errorOf(biscuit.approvals.get(alice, approval.id))).code).toBe('NOT_FOUND')
  })
})

describe('the mirror', () => {
  it('leaves out a record of another tenant, and gives the cursor', async () => {
    const { biscuit, store } = setup({ mode: 'development' })
    const mine = { ...issueRecord('1'), tenant: 't1', connectionId: 'c', syncedAt: '' }
    const query = vi.spyOn(store, 'query')
    query.mockResolvedValue({ records: [mine, { ...mine, tenant: 't2' }], cursor: 'next' })
    expect(await biscuit.query({}, alice)).toEqual({ records: [mine], cursor: 'next' })
  })

  it('hides a link whose other end the policy refuses, and passes another error on', async () => {
    const one = issueRecord('1')
    const chatRef = { connector: 'chat', type: 'message', id: 'm' }
    const filterQuery = vi.fn(({ connectors }: { connectors?: readonly string[] }) =>
      connectors?.includes('chat') ? 'refuse' : {},
    )
    const { biscuit, store } = setup({ policy: { filterQuery } as never })
    const made = await connect(store)
    await biscuit.apply(made, [{ op: 'upsert', record: one }])
    const link: Link = { from: one, to: chatRef, relation: 'mentions', source: 'url' }
    await store.putLinks('t1', [link])
    expect(await biscuit.links(one, alice)).toEqual([])
    filterQuery.mockImplementation(({ connectors }) => {
      if (connectors?.includes('chat')) throw new Error('policy down')
      return {}
    })
    expect((await errorOf(biscuit.links(one, alice))).message).toBe('policy down')
  })
})

describe('the connect flow', () => {
  const redirectUri = 'https://app.test/cb'
  const complete = (biscuit: ReturnType<typeof setup>['biscuit'], params: Record<string, string>) =>
    errorOf(biscuit.connections.complete('acme', params, { redirectUri }))
  const stateOf = (authIndex: number, more: object = {}): string =>
    signState(
      STATE_SECRET,
      { tenant: 't1', connector: 'acme', authIndex, ...more } as never,
      new Date(NOW),
    )

  it('refuses a start that is not complete', async () => {
    const { biscuit } = setup()
    const start = async (options: object): Promise<string> =>
      (await errorOf(biscuit.connections.start('acme', { caller: alice, ...options } as never)))
        .message
    expect(await start({})).toBe('redirectUri is missing.')
    expect(await start({ redirectUri, authIndex: 1 })).toContain('no such auth at index 1')
    expect(await start({ redirectUri, authIndex: 0, kind: 'install' })).toContain('at index 0')
    expect(await start({ redirectUri, authIndex: 9 })).toContain('at index 9')
    const short = setup({ stateSecret: 'short' }).biscuit
    const error = await errorOf(short.connections.start('acme', { caller: alice, redirectUri }))
    expect(error.message).toContain('Set stateSecret')
  })

  it('writes only the parts of the authorize URL that the auth has', async () => {
    const connector = withOauth({
      pkce: false,
      scopes: [],
      extraAuthorizeParams: { prompt: 'consent' },
    })
    const { biscuit } = setup({ connectors: [connector] })
    const { url } = await biscuit.connections.start('acme', { caller: alice, redirectUri })
    const { searchParams } = new URL(url)
    expect([...searchParams.keys()]).toEqual([
      'prompt',
      'response_type',
      'client_id',
      'redirect_uri',
      'state',
    ])
    const spaced = setup({ connectors: [withOauth({ scopeSeparator: ',' })] }).biscuit
    const other = await spaced.connections.start('acme', { caller: alice, redirectUri })
    expect(new URL(other.url).searchParams.get('scope')).toBe('read,write')
  })

  it('refuses a callback whose auth, code or account is not there', async () => {
    const { biscuit } = setup({ handler: () => json({ access_token: 'token-1' }) })
    const gone = 'The OAuth state names an auth that is gone.'
    expect((await complete(biscuit, { state: stateOf(9) })).message).toBe(gone)
    expect((await complete(biscuit, { state: stateOf(1) })).message).toBe(gone)
    expect((await complete(biscuit, { state: stateOf(0), code: '' })).message).toBe(
      'The callback has no code.',
    )
    const identify = async () => ({ account: '' })
    const empty = setup({
      connectors: [withOauth({ identify })],
      handler: () => json({ access_token: 'token-1' }),
    }).biscuit
    expect((await complete(empty, { state: stateOf(0), code: 'c' })).message).toBe(
      'Connector "acme" could not read the account.',
    )
    const named = setup({
      connectors: [withOauth({ identify: async () => ({ account: 'a' }) })],
      handler: () => json({ access_token: 'token-1' }),
    }).biscuit
    expect((await complete(named, { state: stateOf(0), code: 'c' })).message).toBe(
      'A user connection needs a caller with a userId.',
    )
  })

  it('makes the connection live when the connector has no sync, with its label', async () => {
    const identify = async () => ({ account: 'a', accountLabel: 'The account', scopes: ['own'] })
    const connector = { ...withOauth({ identify }), sync: undefined } as unknown as Connector
    const { biscuit, store } = setup({
      connectors: [connector],
      handler: () => json({ access_token: 'token-1', scope: 'x' }),
    })
    const finish = () =>
      biscuit.connections.complete(
        'acme',
        { state: stateOf(0, { userId: 'alice' }), code: 'c' },
        { redirectUri },
      )
    const made = await finish()
    expect(made).toMatchObject({ status: 'live', accountLabel: 'The account', scopes: ['own'] })
    for (const [before, after] of [
      ['needs-reauth', 'live'],
      ['connecting', 'live'],
      ['degraded', 'degraded'],
    ] as const) {
      await store.updateConnection('t1', made.id, { status: before })
      expect(await finish()).toMatchObject({ id: made.id, status: after })
    }
  })

  it('takes a token only with credentials', async () => {
    const { biscuit } = setup()
    const create = { caller: { tenant: 't1' }, credentials: undefined as never }
    const error = await errorOf(biscuit.connections.createWithToken('acme', create))
    expect(error.message).toBe('credentials is missing.')
    const made = await biscuit.connections.createWithToken('acme', {
      caller: { tenant: 't1' },
      credentials: { accessToken: 'bot-token-1' },
    })
    expect(made).toMatchObject({ kind: 'install', account: 'team-1' })
  })
})

describe('apply and webhook', () => {
  const ref = (id: string): RecordRef => ({ connector: 'acme', type: 'issue', id })

  it('states the scope of a removed record: from the store, else from the tombstone', async () => {
    const { biscuit, store } = setup()
    const made = await connect(store)
    const removed: unknown[] = []
    biscuit.onChange(event => void removed.push(...(event.removed ?? [])))
    await biscuit.apply(made, [
      { op: 'upsert', record: { ...issueRecord('1'), scope: 'kept' } },
      { op: 'upsert', record: { ...issueRecord('2'), scope: undefined } as never },
    ])
    const query = vi.spyOn(store, 'query')
    await biscuit.apply(made, [
      { op: 'upsert', record: { ...issueRecord('1'), deleted: true, scope: 'other' } },
      { op: 'upsert', record: { ...issueRecord('2'), deleted: true, scope: 'stated' } },
    ])
    expect(removed).toEqual([
      { ref: ref('1'), scope: 'kept', connectionId: made.id },
      { ref: ref('2'), scope: 'stated', connectionId: made.id },
    ])
    await biscuit.apply(made, [{ op: 'upsert', record: issueRecord('3') }])
    query.mockRejectedValueOnce(new Error('down'))
    await biscuit.apply(made, [{ op: 'delete', ref: ref('3') }])
    expect(removed.at(-1)).toEqual({ ref: ref('3'), connectionId: made.id })
  })

  it('drops a refetch with no resource, and tells each listener before it fails', async () => {
    const { biscuit, store, calls } = setup()
    const made = await connect(store)
    await biscuit.apply(made, [{ op: 'refetch', ref: { ...ref('1'), type: 'user' } }])
    expect(calls).toHaveLength(0)
    const seen: string[] = []
    const stop = biscuit.onChange(() => {
      seen.push('one')
      throw new Error('first')
    })
    biscuit.onChange(() => {
      seen.push('two')
      throw new Error('second')
    })
    const change = [{ op: 'upsert', record: issueRecord('9') }] as const
    expect((await errorOf(biscuit.apply(made, change))).message).toBe('first')
    expect(seen).toEqual(['one', 'two'])
    stop()
    const next = [{ op: 'upsert', record: issueRecord('8') }] as const
    expect((await errorOf(biscuit.apply(made, next))).message).toBe('second')
  })

  it('answers with no delivery id, no account and no connection', async () => {
    const release = vi.fn(async () => undefined)
    const hooks = {
      verify: async () => undefined,
      account: (request: { rawBody: string }) => request.rawBody || undefined,
      changes: async (): Promise<never[]> => [],
    }
    const { biscuit, store } = setup({
      connectors: [acme({ webhooks: hooks as never })],
      store: { ...memoryStore(), releaseDelivery: release } as Store,
    })
    const send = (rawBody: string) =>
      biscuit.webhook('acme', { headers: {}, rawBody, query: {} }).then(answer => answer.body)
    expect(await send('')).toBe('Ignored')
    expect(await send('team-1')).toBe('No connection')
    await connect(store)
    expect(await send('team-1')).toBe('OK')
    hooks.changes = async () => {
      throw new Error('x')
    }
    expect(await send('team-1')).toBe('The webhook failed')
    expect(release).not.toHaveBeenCalled()
    hooks.verify = async () => {
      throw new Error('x')
    }
    expect(await send('team-1')).toBe('The webhook could not be verified')
    expect(await biscuit.webhook('chat', { headers: {}, rawBody: '', query: {} })).toEqual({
      status: 404,
      body: 'Not found',
    })
  })
})

describe('createHttpClient', () => {
  const connection = {
    id: 'c1',
    tenant: 't1',
    connector: 'acme',
    meta: {},
  } as unknown as Connection
  const sleeps: number[] = []
  const make = (handler: FakeHandler, extra: Doc = {}) => {
    sleeps.length = 0
    const { fetch, calls } = fakeFetch(handler)
    const http = createHttpClient({
      connector: base,
      connection,
      credentials: async () => ({ accessToken: 'token-secret-abc123' }),
      fetch,
      sleep: async ms => void sleeps.push(ms),
      now: () => new Date(NOW),
      ...extra,
    })
    return { http, calls }
  }
  const send = async (response: () => Response, request: Partial<HttpRequest> = {}) =>
    make(response).http.request({ url: '/x', ...request })

  it('reads each kind of body', async () => {
    const body =
      (text: string | null, type?: string, status = 200) =>
      () => {
        const response = new Response(text, { status })
        response.headers.delete('content-type')
        if (type !== undefined) response.headers.set('content-type', type)
        return response
      }
    const data = async (...args: Parameters<typeof body>) => (await send(body(...args))).data
    expect(await data('a')).toBe('a')
    expect(await data('', 'application/json')).toBeUndefined()
    expect(await data('{', 'application/json')).toBe('{')
    expect(await data('<a/>', 'application/atom+xml')).toBe('<a/>')
    expect(await data('a=1', 'application/x-www-form-urlencoded')).toBe('a=1')
    expect(await data(null, 'application/json', 204)).toBeUndefined()
    expect(await data('x', 'image/png')).toBeInstanceOf(ArrayBuffer)
    expect((await send(body('x', 'text/plain'), { method: 'head' })).data).toBeUndefined()
  })

  it('writes each kind of query value, and keeps a content type of the caller', async () => {
    const { http, calls } = make(() => json({}))
    const query = { a: [1, null, 'b'], c: { d: 1 }, e: null, f: false }
    await http.request({ url: 'x', query })
    expect(calls[0]!.url.search).toBe('?a=1&a=b&c=%7B%22d%22%3A1%7D&f=false')
    const headers = { 'content-type': 'application/own' }
    await http.request({ url: 'x', method: 'post', json: {}, headers })
    await http.request({ url: 'x', method: 'post', form: { a: 1 }, headers })
    await http.request({ url: 'x', method: 'post', body: 'raw' })
    expect(calls.slice(1).map(call => [call.headers.get('content-type'), call.text])).toEqual([
      ['application/own', '{}'],
      ['application/own', 'a=1'],
      [null, 'raw'],
    ])
  })

  it('refuses a base URL and a URL that it cannot read', async () => {
    const bad = make(() => json({}), { connector: { ...base, baseUrl: 'no address' } }).http
    expect((await errorOf(bad.request({ url: 'x' }))).code).toBe('CONFIG')
    for (const url of ['//evil.test/x', 'file:///etc/passwd', 'javascript:1']) {
      expect((await errorOf(send(() => json({}), { url }))).code).toBe('INVALID_INPUT')
    }
  })

  it('sends no credentials when the request says so, or when there is no token', async () => {
    const { http, calls } = make(() => json({}))
    await http.request({ url: 'x', auth: false })
    await http.request({ url: 'https://other.test/x', auth: true })
    const none = make(() => json({}), { credentials: async () => ({}) })
    await none.http.request({ url: 'x' })
    const sent = [...calls, ...none.calls].map(call => call.headers.has('authorization'))
    expect(sent).toEqual([false, true, false])
  })

  it('takes the wait from a date, from classify, from the reset, else from the backoff', async () => {
    const waits = async (
      verdict: unknown,
      headers: Record<string, string> = {},
      extra: Doc = {},
    ) => {
      const classify = verdict === undefined ? undefined : () => verdict
      const connector = { ...base, rateLimit: undefined, classify }
      const { http } = make(() => json({}, { status: 429, headers }), {
        connector,
        maxRetries: 2,
        ...extra,
      })
      const error = await errorOf(http.request({ url: 'x' }))
      return [error.code, ...sleeps]
    }
    const limited = (more: object = {}) => ({ kind: 'rate-limited', ...more })
    const date = new Date(NOW + 5000).toUTCString()
    expect(await waits(undefined, { 'retry-after': date })).toEqual(['RATE_LIMITED', 5000, 5000])
    expect(await waits(undefined, { 'retry-after': '-5' })).toEqual(['RATE_LIMITED', 0, 0])
    expect(await waits(undefined, { 'retry-after': 'soon' })).toEqual(['RATE_LIMITED', 500, 1000])
    expect(await waits(limited({ retryAfterSeconds: 2 }))).toEqual(['RATE_LIMITED', 2000, 2000])
    expect(await waits(limited({ resetAt: new Date(NOW + 3000).toISOString() }))).toEqual([
      'RATE_LIMITED',
      3000,
      3000,
    ])
    expect(await waits(limited({ resetAt: 'soon' }))).toEqual(['RATE_LIMITED', 500, 1000])
    expect(await waits(limited())).toEqual(['RATE_LIMITED', 500, 1000])
    const own = { ...base, rateLimit: () => ({ remaining: 0, resetAt: 'soon' }) }
    expect(await waits(undefined, {}, { connector: own })).toEqual(['RATE_LIMITED', 500, 1000])
    expect(await waits(undefined, {}, { maxDelayMs: 10, baseDelayMs: 20 })).toEqual([
      'RATE_LIMITED',
    ])
  })

  it('follows the verdict of classify', async () => {
    const seen: unknown[] = []
    const verdicts: unknown[] = []
    const classify = ({ data }: { data: unknown }) => {
      seen.push(data)
      return verdicts.shift()
    }
    const run = async (verdict: unknown, response: () => Response) => {
      verdicts.push(verdict)
      const { http } = make(response, { connector: { ...base, classify } })
      return http.request({ url: 'x', auth: false })
    }
    expect((await run(undefined, () => json({ a: 1 }))).data).toEqual({ a: 1 })
    const failed = await errorOf(run({ kind: 'error', message: 'No.' }, () => json({ a: 2 })))
    expect(failed.message).toBe(`GET ${BASE}/x failed: No.`)
    expect(failed.details).toMatchObject({ body: '{"a":2}' })
    const reauth = await errorOf(run({ kind: 'needs-reauth' }, () => json({})))
    expect(reauth.code).toBe('NEEDS_REAUTH')
    const image = () => new Response('x', { headers: { 'content-type': 'image/png' } })
    expect((await run(undefined, image)).data).toBeInstanceOf(ArrayBuffer)
    expect(seen).toEqual([{ a: 1 }, { a: 2 }, {}, undefined])
  })

  it('retries a network failure, but not for a POST or a stream', async () => {
    const down: FakeHandler = () => {
      throw new TypeError('down')
    }
    const { http, calls } = make(down, { maxRetries: 2, maxDelayMs: 600 })
    expect((await errorOf(http.request({ url: 'x' }))).code).toBe('UPSTREAM')
    expect([calls.length, ...sleeps]).toEqual([3, 500, 600])
    await errorOf(http.request({ url: 'x', method: 'POST' }))
    await errorOf(http.request({ url: 'x', method: 'PUT', body: new ReadableStream() as never }))
    expect(calls).toHaveLength(5)
  })

  it('leaves the body out of the details when there is none', async () => {
    const none = await errorOf(send(() => new Response(null, { status: 404 })))
    expect(none.details).toEqual({ method: 'GET', url: `${BASE}/x` })
    const text = await errorOf(send(() => new Response('gone', { status: 404 })))
    expect(text.details).toMatchObject({ body: 'gone' })
  })

  it('waits with a timer by default, and stops for an abort', async () => {
    const limited = () => json({}, { status: 429, headers: { 'retry-after': '0.01' } })
    const { http, calls } = make(limited, { sleep: undefined, maxRetries: 1 })
    expect((await errorOf(http.request({ url: 'x' }))).code).toBe('RATE_LIMITED')
    expect(calls).toHaveLength(2)
    const stop = new AbortController()
    const slow = () => json({}, { status: 429, headers: { 'retry-after': '20' } })
    const waiting = make(slow, { sleep: undefined }).http.request({ url: 'x', signal: stop.signal })
    setTimeout(() => stop.abort(new Error('stopped')), 5)
    expect((await errorOf(waiting)).message).toBe('stopped')
    const early = make(slow, { sleep: undefined }).http.request({ url: 'x', signal: stop.signal })
    expect((await errorOf(early)).message).toBe('stopped')
  })
})

describe('operations', () => {
  const op = (changes: Doc = {}): RestOperation =>
    ({ kind: 'rest', name: 'a.b.c', method: 'POST', path: '/x', params: {}, ...changes }) as never

  it('build each kind of body', () => {
    expect(restRequest(op(), undefined)).toEqual({
      method: 'POST',
      url: '/x',
      query: {},
      headers: {},
    })
    expect(() => restRequest(op(), 'text')).toThrow('the input must be an object')
    expect(() => restRequest(op({ bodyKey: 'b', encoding: 'form' }), { b: 'x' })).toThrow(
      'form body',
    )
    expect(() => restRequest(op({ bodyKey: 'b', encoding: 'multipart' }), { b: 'x' })).toThrow(
      'multipart body',
    )
    expect(restRequest(op({ bodyKey: 'b' }), { b: undefined })).not.toHaveProperty('json')
    const file = new Blob(['x'])
    const input = { file, text: 't', n: 5, none: null, tags: ['a', 'b'], list: [{ a: 1 }], o: {} }
    const form = restRequest(op({ encoding: 'multipart' }), input).body as FormData
    expect([...form.keys()]).toEqual(['file', 'text', 'n', 'tags', 'tags', 'list', 'o'])
    expect([form.get('n'), form.get('list'), form.get('o')]).toEqual(['5', '[{"a":1}]', '{}'])
    const placed = op({ path: '/x/{id}', params: { id: 'path', old: 'path', h: 'header' } })
    expect(restRequest(placed, { id: 'a b', old: 1, h: 2, skip: undefined })).toEqual({
      method: 'POST',
      url: '/x/a%20b',
      query: {},
      headers: { h: '2' },
    })
  })

  it('read the errors of a GraphQL answer', async () => {
    const action = graphqlAction({ name: 'a.b.c', document: 'q', field: 'f' } as GraphqlOperation)
    const run = (data: unknown): Promise<unknown> => {
      const request = async () => ({ status: 200, data, headers: new Headers() })
      return action.run({ http: { request } } as unknown as ActionContext, null) as Promise<unknown>
    }
    expect((await errorOf(run('text'))).message).toContain('not an object')
    const error = await errorOf(run({ errors: [null, { message: 'm', path: ['a', 0] }] }))
    expect(error.message).toBe('a.b.c: GraphQL error: Unknown error')
    expect(error.details).toEqual({
      errors: [{ message: 'Unknown error' }, { message: 'm', path: 'a.0' }],
    })
    expect(await run({ data: { f: 1 }, errors: [] })).toBe(1)
    expect(await run({ data: null })).toBeUndefined()
  })

  const pages = async (
    pagination: unknown,
    outputs: unknown[],
    input: Doc = {},
    maxPages?: number,
  ) => {
    const sent: unknown[] = []
    const action = {
      name: 'a.b.c',
      pagination,
      run: async (_context: unknown, given: unknown) => {
        sent.push(given)
        return outputs[sent.length - 1]
      },
    } as unknown as Action<never, unknown>
    const got: unknown[] = []
    const options = maxPages === undefined ? {} : { maxPages }
    for await (const page of paginate(action, {} as ActionContext, input, options)) got.push(page)
    return { got, sent }
  }

  it('page by number until a page is short, empty or no list', async () => {
    const spec = { style: 'page', pageParam: 'page', sizeParam: 'size' }
    const full = { items: [1, 2], total: 9 }
    const short = await pages(spec, [full, { items: [3] }], { size: 2 })
    expect(short.sent).toEqual([
      { size: 2, page: 1 },
      { size: 2, page: 2 },
    ])
    expect((await pages(spec, [full, full, []], { page: 'x' })).got).toHaveLength(2)
    expect((await pages(spec, [[]])).got).toEqual([[]])
    expect((await pages(spec, [{ a: [1], b: [2] }])).got).toHaveLength(1)
    expect((await pages(spec, [full, full], {}, 2)).got).toHaveLength(2)
    expect((await pages({ ...spec, sizeParam: undefined }, [[1], [], [1]])).got).toHaveLength(1)
  })

  it('page by cursor until there is no new one', async () => {
    const spec = { style: 'cursor', cursorParam: 'c', nextPath: 'next', hasMorePath: 'more' }
    const page = (next: unknown, more: unknown = true) => ({ next, more })
    const count = async (...outputs: unknown[]): Promise<number> =>
      (await pages(spec, outputs)).got.length
    expect(await count(page('a'), page(''))).toBe(2)
    expect(await count(page(null))).toBe(1)
    expect(await count(page('a', false))).toBe(1)
    expect(await count(page('a'), page('a'), page('b'))).toBe(2)
    expect((await pages(undefined, ['one', 'two'])).got).toEqual(['one'])
  })

  it('follow the Link header until it repeats', async () => {
    const urls: string[] = []
    const links = ['</2>; rel="next"', '</1>; rel=prev, </2>; rel=next', null]
    const request = async ({ url }: HttpRequest) => {
      urls.push(url)
      const link = links[urls.length - 1]
      return { data: url, headers: new Headers(link ? { link } : {}) }
    }
    const context = { http: { request } } as unknown as ActionContext
    const action = { ...op({ path: '/1' }), pagination: { style: 'link-header' } }
    const got: unknown[] = []
    for await (const page of paginate(action as never, context)) got.push(page)
    expect(got).toEqual(['/1', '/2'])
    const odd = paginate({ ...action, kind: 'graphql' } as never, context)
    expect((await errorOf(odd.next())).code).toBe('CONFIG')
  })
})

describe('links', () => {
  const from = { connector: 'chat', type: 'message', id: 'm' }
  const reference = (pattern: RegExp) => ({
    id: 'acme',
    references: [
      {
        pattern,
        resolve: (match: RegExpMatchArray) => ({
          connector: 'acme',
          type: 'issue',
          id: match[1]!,
        }),
      },
    ],
  })

  it('stop at 500 mentions, and take a pattern with no g flag', () => {
    const text = Array.from({ length: 600 }, (_, index) => `#${index}`).join(' ')
    expect(findMentions(from, text, [reference(/#(\d+)/)])).toHaveLength(500)
    expect(findMentions(from, '#1 #1', [reference(/#(\d+)/g), { id: 'none' }])).toHaveLength(1)
  })

  it('do nothing with no tenant, and keep the links of another rule', async () => {
    const store = memoryStore()
    const clear = vi.spyOn(store, 'clearLinks')
    const record = { connector: 'acme', type: 'user', id: '1', data: {} }
    await linkRecords({ store, connectors: [], tenant: '', records: [record] })
    expect(clear).not.toHaveBeenCalled()

    const rule = { name: 'email', key: (person: { email?: string }) => person.email }
    const person = (id: string, email?: string) => ({
      ...record,
      id,
      shared: { type: 'person', name: id, ...(email ? { email } : {}) } as const,
    })
    const pass = (...records: ReturnType<typeof person>[]) =>
      linkRecords({ store, connectors: [], personRules: [rule], tenant: 't', records })
    const keyRef = personKeyRef('email', 'a')
    const odd = { from: person('9'), to: keyRef, relation: 'other', source: 'rule:email' }
    await store.putLinks('t', [odd, { ...odd, relation: 'person-key', source: 'x' }])
    await pass(person('1', 'a'), person('2', 'a'), person('3', 'a'))
    const same = async (id: string): Promise<string[]> =>
      (await store.links('t', { ...record, id }))
        .filter(link => link.relation === 'same-person' && link.from.id === id)
        .map(link => link.to.id)
        .sort()
    expect(await same('1')).toEqual(['2', '3'])
    await pass(person('1'))
    expect([await same('1'), await same('2')]).toEqual([[], ['3']])
    await pass(person('2'))
    expect(await same('3')).toEqual([])
  })
})

describe('state', () => {
  const now = new Date(NOW)
  it('refuses a signed payload of another shape', async () => {
    const { createHmac, hkdfSync } = await import('node:crypto')
    const key = Buffer.from(
      hkdfSync('sha256', STATE_SECRET, Buffer.alloc(0), 'biscuit/oauth-state/sign/v1', 32),
    )
    const sign = (text: string): string => {
      const body = Buffer.from(text).toString('base64url')
      return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`
    }
    const good = { v: 1, t: 't1', c: 'acme', a: 0, n: 'n', e: NOW / 1000 + 5 }
    expect(verifyState(STATE_SECRET, sign(JSON.stringify(good)), now)).toEqual({
      tenant: 't1',
      connector: 'acme',
      authIndex: 0,
      nonce: 'n',
      expiresAt: good.e,
    })
    for (const changes of [
      { v: 2 },
      { t: 5 },
      { c: 5 },
      { a: '0' },
      { n: 5 },
      { e: '9' },
      { e: NOW / 1000 },
      { u: 5 },
      { s: 'x' },
      { p: 5 },
      { p: 'AAAA' },
    ]) {
      const state = sign(JSON.stringify({ ...good, ...changes }))
      expect(() => verifyState(STATE_SECRET, state, now), JSON.stringify(changes)).toThrow(
        'invalid or expired',
      )
    }
    for (const state of [sign('{'), sign('[]'), undefined, 'a', 'a.', '.b', 'a.b.c']) {
      expect(() => verifyState(STATE_SECRET, state, now)).toThrow('invalid or expired')
    }
    expect(() => verifyState('short', 'a.b', now)).toThrow('stateSecret')
  })
})

describe('define', () => {
  const action = base.actions[0]!
  it.each<[unknown, string]>([
    [undefined, 'An action must be an object.'],
    [{ ...action, title: '' }, 'title is missing'],
    [{ ...action, description: 5 }, 'description is missing'],
    [{ ...action, connector: 'A' }, 'invalid connector id'],
    [{ ...action, identities: 'user' }, 'identities must hold'],
    [{ ...action, identities: ['x'] }, 'identities must hold'],
  ])('refuses the action %#', (value, text) => {
    expect(() => defineAction(value as never)).toThrow(text)
  })

  it.each<[unknown, string]>([
    [undefined, 'A connector must be an object.'],
    [{ ...base, name: '' }, 'name is missing'],
    [{ ...base, auth: {} }, 'auth must be an array'],
    [{ ...base, auth: [{ type: 'x', kind: 'user' }] }, 'invalid type or kind'],
    [{ ...base, actions: {} }, 'actions must be an array'],
    [{ ...base, types: {} }, 'types must be an array'],
    [{ ...base, sync: [{ name: 'a' }, { name: 'a' }] }, 'duplicate sync resource "a"'],
    [{ ...base, references: [{ pattern: /x/ }] }, 'needs the "g" flag'],
  ])('refuses the connector %#', (value, text) => {
    expect(() => defineConnector(value as never)).toThrow(text)
  })

  it('keeps an action that is frozen already, and a connector with few parts', () => {
    const defined = defineAction(action)
    expect(defineAction(defined)).toBe(defined)
    expect(defineConnector({ ...chat(), types: [] }).id).toBe('chat')
  })
})

describe('memoryStore', () => {
  const store = memoryStore()

  it('refuses a lease, a cursor and an update that are not valid', async () => {
    for (const ttl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect((await errorOf(store.lease!('k', ttl))).message).toContain('above 0')
    }
    expect((await errorOf(store.lease!('', 5))).message).toBe('A lease needs a key.')
    const encode = (value: unknown): string =>
      Buffer.from(JSON.stringify(value)).toString('base64url')
    for (const cursor of ['%', encode(['a']), encode({}), encode([1, 2])]) {
      expect((await errorOf(store.listSyncableConnections!({ cursor }))).code).toBe('INVALID_INPUT')
    }
    const o = 'updated-desc'
    for (const cursor of [
      '%',
      encode([]),
      encode({ o: 'x', k: [0, 0, 'a'] }),
      encode({ o, k: 5 }),
      encode({ o, k: ['0', 0, 'a'] }),
      encode({ o, k: [0, '0', 'a'] }),
      encode({ o, k: [0, 0, 5] }),
    ]) {
      expect((await errorOf(store.query('t1', { cursor }, {}))).code).toBe('INVALID_INPUT')
    }
  })

  it('pages the connections in the order of their time and id', async () => {
    const own = memoryStore({ now: () => new Date(NOW) })
    const ids = ['c', 'a', 'b']
    for (const id of ids) await connect(own, { id, account: id })
    await connect(own, { id: 'gone', status: 'removed' })
    const first = await own.listSyncableConnections!({ limit: 2 })
    expect(first.connections.map(item => item.id)).toEqual(['a', 'b'])
    const next = await own.listSyncableConnections!({ cursor: first.cursor! })
    expect(next.connections.map(item => item.id)).toEqual(['c'])
    expect(next).not.toHaveProperty('cursor')
  })

  it('shows a record by its connection, its connector and its scope', async () => {
    const made = await connect(store)
    await store.applyChanges(made, [
      { op: 'upsert', record: { ...issueRecord('1'), scope: 'a' } },
      { op: 'upsert', record: { ...issueRecord('2'), scope: undefined } as never },
      { op: 'refetch', ref: issueRecord('3') },
      { op: 'delete', ref: issueRecord('4') },
    ])
    const seen = async (visibility: object): Promise<string[]> =>
      (await store.query('t1', {}, visibility)).records.map(record => record.id).sort()
    expect(await seen({})).toEqual(['1', '2'])
    expect(await seen({ connections: ['x'] })).toEqual([])
    expect(await seen({ scopes: {} })).toEqual([])
    expect(await seen({ scopes: { acme: 'all' } })).toEqual(['1', '2'])
    expect(await seen({ scopes: { acme: ['a'] } })).toEqual(['1'])
    expect(await seen({ scopes: { acme: 'odd' } })).toEqual([])
    const find = async (query: object): Promise<string[]> =>
      (await store.query('t1', query, {})).records.map(record => record.id).sort()
    expect(await find({ type: 'user' })).toEqual([])
    expect(await find({ shared: true, type: 'person' })).toEqual([])
    expect(await find({ connectors: ['chat'] })).toEqual([])
    expect(await find({ ids: ['2'] })).toEqual(['2'])
    expect(await find({ updatedSince: '2999-01-01' })).toEqual([])
    expect((await errorOf(store.query('t1', { where: { 'a.': 1 } }, {}))).code).toBe(
      'INVALID_INPUT',
    )
  })

  it('keeps the sync states of other connections', async () => {
    const [one, two] = [
      await connect(store, { account: 'x' }),
      await connect(store, { account: 'y' }),
    ]
    for (const { id } of [one, two]) {
      await store.setSyncState({ connectionId: id, resource: 'r', phase: 'poll', records: 1 })
    }
    await store.removeConnection('t1', one.id)
    expect(await store.listSyncStates(one.id)).toEqual([])
    expect(await store.listSyncStates(two.id)).toHaveLength(1)
  })

  it('lists the newest approval first, and changes only the fields of a patch', async () => {
    const own = memoryStore({ now: () => new Date(NOW) })
    const approval = (id: string, createdAt?: string) =>
      ({ id, tenant: 't1', state: 'pending', createdAt }) as never
    for (const [id, time] of [
      ['b', '2026-01-01'],
      ['a', '2026-01-01'],
      ['c', '2026-02-01'],
      ['d', 'bad'],
    ]) {
      await own.createApproval(approval(id!, time))
    }
    expect((await own.listApprovals('t1')).map(item => item.id)).toEqual(['c', 'a', 'b', 'd'])
    expect((await errorOf(own.createApproval(approval('a')))).code).toBe('INVALID_INPUT')
    expect((await errorOf(own.updateApproval('t2', 'a', {}))).code).toBe('NOT_FOUND')
    const patch = { state: 'constructor' } as never
    expect((await errorOf(own.updateApproval('t1', 'a', patch))).code).toBe('INVALID_INPUT')
    expect(await own.updateApproval('t1', 'a', { reason: 'r', decidedBy: 'me' })).toEqual({
      id: 'a',
      tenant: 't1',
      state: 'pending',
      createdAt: '2026-01-01',
      reason: 'r',
      decidedBy: 'me',
    })
    const failed = await own.updateApproval('t1', 'a', { state: 'failed' })
    expect(failed).not.toHaveProperty('decidedAt')
    const expired = await own.updateApproval('t1', 'b', { state: 'expired' })
    expect(expired.decidedAt).toBe('2026-12-11T00:00:00.000Z')
    expect(await own.updateApproval('t1', 'b', { state: 'expired' })).toEqual(expired)
    const late = { state: 'failed', decidedAt: 'then' } as const
    expect((await own.updateApproval('t1', 'c', late)).decidedAt).toBe('then')
  })
})

describe('util and validate', () => {
  it('read a path, hide the secrets and write a time', () => {
    expect(getPath([{ a: 1 }], '0.a')).toBe(1)
    expect(getPath([1], 'x')).toBeUndefined()
    expect(getPath({}, 'constructor')).toBeUndefined()
    expect(getPath('text', 'length')).toBeUndefined()
    expect(secretValues(undefined)).toEqual([])
    const extra = { a: 'longest-value', b: 5 } as never
    expect(secretValues({ accessToken: 'short', refreshToken: 'longer', extra })).toEqual([
      'longest-value',
      'longer',
    ])
    expect(redact('a secret text', ['secret'], 8)).toBe('a [redac…')
    expect(errorMessage('text')).toBe('text')
    expect(isoTime(NOW)).toBe('2026-12-11T00:00:00.000Z')
    expect(isoTime(Number.NaN)).toBeUndefined()
  })

  it('give one issue for each place and keyword, and always one', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: { a: { type: 'string' } },
    }
    expect(schemaIssues(schema, { b: 1 })).toEqual([
      { path: '/b', message: 'This value is not allowed here.' },
    ])
    expect(schemaIssues({ allOf: [{ minimum: 5 }, { minimum: 6 }] }, 1)).toHaveLength(1)
    expect(schemaIssues({ allOf: [false] }, 1).length).toBeGreaterThan(0)
    const bad = { $ref: '#/nothing' }
    expect(() => schemaIssues(bad, 1)).toThrow('The schema')
  })
})

describe('a tenant that is not the one of the caller', () => {
  it('sees nothing', async () => {
    const { biscuit, store } = setup({ mode: 'development', handler: defaultHandler })
    const made = await connect(store)
    vi.spyOn(store, 'listConnections').mockResolvedValue([made])
    expect(await biscuit.connections.list(mallory)).toEqual([])
    expect(await biscuit.connections.list(alice)).toEqual([made])
  })
})
