// The tools with a fake runtime: each call that a tool makes, and each result, in full.
import {
  UNTRUSTED_NOTICE,
  type ActionMeta,
  type Biscuit,
  type Caller,
  type StoredRecord,
} from '@biscuit-ts/core'
import { describe, expect, it } from 'vitest'
import {
  createToolNames,
  createTools,
  META_TOOL_NAMES,
  rankActions,
  stableHash,
  toolNamesOf,
  type CreateToolsOptions,
} from '../src/index.js'

const caller: Caller = { tenant: 't1', userId: 'ada' }
const action = (name: string, more: Partial<ActionMeta> = {}): ActionMeta => ({
  name,
  connector: name.split('.')[0]!,
  title: '',
  description: '',
  risk: 'read',
  input: { type: 'object' },
  ...more,
})

function setup(options: Partial<CreateToolsOptions> = {}, answers: Record<string, unknown> = {}) {
  const calls: unknown[][] = []
  const actions = [action('acme.get', { title: 'Get', deprecated: true }), action('acme.list')]
  const reply =
    (name: string, fallback: unknown) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args])
      return answers[name] ?? fallback
    }
  const biscuit = {
    actions: (filter?: unknown) => {
      if (filter !== undefined) calls.push(['actions', filter])
      return actions
    },
    run: reply('run', { status: 'done', output: 1 }),
    query: reply('query', { records: [] }),
    get: reply('get', undefined),
    links: reply('links', []),
    connections: { list: reply('connections', []) },
  } as unknown as Biscuit
  const tools = createTools(biscuit, { caller, ...options })
  const run = async (name: string, input?: unknown, callOptions?: object) =>
    tools.find(tool => tool.name === name)!.execute(input, callOptions)
  return { biscuit, tools, calls, run }
}

describe('createTools', () => {
  it('adds each group of tools only when the options ask for it', () => {
    const names = (options: Partial<CreateToolsOptions>) =>
      setup(options).tools.map(tool => tool.name)
    expect(names({})).toEqual([...META_TOOL_NAMES])
    expect(names({ discovery: false })).toEqual(META_TOOL_NAMES.slice(2))
    expect(names({ mirror: false })).toEqual(META_TOOL_NAMES.slice(0, 2))
    expect(names({ mirror: false, discovery: false, actions: ['acme.*'] })).toEqual([
      'acme_get',
      'acme_list',
    ])
    expect(names({ mirror: false, discovery: false, actions: ['acme.get', '*get'] })).toEqual([
      'acme_get',
    ])
    expect(() => names({ actions: ['acme.*', 'x.*', 'acme?get'] })).toThrow(
      'No action matches: x.*, acme?get',
    )
    expect(() => createTools(setup().biscuit, undefined as never)).toThrow(/needs a caller/)
  })

  it('describes a deprecated action', () => {
    const { tools } = setup({ actions: ['acme.*'] })
    expect(tools.slice(0, 2).map(tool => tool.description)).toEqual(['Deprecated.', ''])
  })

  it('names the same tools in toolNamesOf', () => {
    const { biscuit } = setup()
    expect(toolNamesOf(biscuit).entries).toEqual([
      ['acme.get', 'acme_get'],
      ['acme.list', 'acme_list'],
    ])
  })

  it('refuses a caller that is not an object with a tenant', async () => {
    for (const bad of [null, 'ada', { tenant: '' }, { tenant: 1 }]) {
      const { run, calls } = setup({ caller: () => bad as never })
      expect(await run('biscuit_query', {})).toMatchObject({
        code: 'REFUSED',
        structured: { message: 'The call has no caller with a tenant.' },
      })
      expect(calls).toEqual([])
    }
  })
})

describe('the calls of an action', () => {
  it('gives the input, the connection and the signal to the runtime', async () => {
    const { run, calls } = setup({ actions: ['acme.get'] })
    const { signal } = new AbortController()
    await run('acme_get', { a: 1 }, { signal, connectionId: 'c1' })
    await run('acme_get')
    await run('biscuit_run_action', { action: 'acme_get', input: { b: 1 } }, { connectionId: 'c1' })
    await run('biscuit_run_action', { action: 'x', connectionId: 'c2' }, { connectionId: 'c1' })
    expect(calls).toStrictEqual([
      ['run', 'acme.get', { a: 1 }, caller, { connectionId: 'c1', signal }],
      ['run', 'acme.get', {}, caller, {}],
      ['run', 'acme.get', { b: 1 }, caller, { connectionId: 'c1' }],
      ['run', 'x', {}, caller, { connectionId: 'c2' }],
    ])
  })

  it('limits a result to 100000 bytes, and hides a credential, when no option says so', async () => {
    const answer = { run: { status: 'done', output: { token: 'abc', body: 'x'.repeat(100_000) } } }
    const { truncated, text } = await setup({ actions: ['acme.get'] }, answer).run('acme_get')
    expect(truncated).toBe(true)
    expect(text).toContain('[redacted]')
    const open = setup({ actions: ['acme.get'], maxResultBytes: 0, redactSecrets: false }, answer)
    expect(await open.run('acme_get')).toMatchObject({
      truncated: false,
      structured: { data: { token: 'abc' } },
    })
  })

  it('gives the rate limit, and cuts a list by its items', async () => {
    const output = Array.from({ length: 50 }, (_, id) => ({ id }))
    const rateLimit = { remaining: 1 }
    const { run } = setup(
      { actions: ['acme.get'], maxResultBytes: 500 },
      { run: { status: 'done', output, rateLimit } },
    )
    const { structured } = await run('acme_get')
    expect(structured).toMatchObject({ action: 'acme.get', rateLimit, truncated: true })
    expect(structured['data']).toEqual(output.slice(0, (structured['data'] as unknown[]).length))
    const plain = setup({ actions: ['acme.get'] })
    expect((await plain.run('acme_get')).structured).toStrictEqual({
      status: 'done',
      action: 'acme.get',
      notice: UNTRUSTED_NOTICE,
      data: 1,
    })
  })
})

describe('biscuit_find_actions', () => {
  it('gives the filters to the runtime, and 10 actions at most', async () => {
    const { run, calls } = setup({ actions: ['acme.list'] })
    const { structured } = await run('biscuit_find_actions', { query: 'acme' })
    expect(structured).toStrictEqual({
      status: 'done',
      total: 2,
      actions: [
        {
          action: 'acme.list',
          title: '',
          description: '',
          risk: 'read',
          tool: 'acme_list',
          input: { type: 'object' },
        },
        {
          action: 'acme.get',
          title: 'Get',
          description: '',
          risk: 'read',
          deprecated: true,
          input: { type: 'object' },
        },
      ],
    })
    await run('biscuit_find_actions', { query: 'a', connector: 'acme', risk: 'read' })
    expect(calls).toStrictEqual([
      ['actions', {}],
      ['actions', { connector: 'acme', risk: 'read' }],
    ])
    expect((await run('biscuit_find_actions')).code).toBe('INVALID_INPUT')
  })
})

describe('the tools of the mirror', () => {
  const stored: StoredRecord = {
    connector: 'acme',
    type: 'issue',
    id: '1',
    data: { n: 1 },
    tenant: 't1',
    connectionId: 'c1',
    syncedAt: '2026-01-01T00:00:00Z',
  }

  it('gives a query to the runtime, with a limit of 20', async () => {
    const page = { records: [{ ...stored, deleted: false }], cursor: 'next' }
    const { run, calls } = setup({}, { query: page })
    const { structured } = await run('biscuit_query')
    expect(structured['data']).toStrictEqual({
      records: [{ connector: 'acme', type: 'issue', id: '1', data: { n: 1 }, connectionId: 'c1' }],
      cursor: 'next',
    })
    await run('biscuit_query', { limit: 5, type: 'issue' })
    expect(calls).toStrictEqual([
      ['query', { limit: 20 }, caller],
      ['query', { limit: 5, type: 'issue' }, caller],
    ])
    expect((await setup().run('biscuit_query')).structured['data']).toStrictEqual({ records: [] })
  })

  it('gives a search to the runtime, and a short form of each hit', async () => {
    const full: StoredRecord = {
      ...stored,
      title: 't'.repeat(300),
      url: 'https://x',
      text: 'x'.repeat(400),
      updatedAt: '2026-01-01T00:00:00Z',
      score: 0,
      shared: { type: 'person', name: 'Ada' },
    }
    const { run, calls } = setup({}, { query: { records: [full, stored] } })
    const { structured } = await run('biscuit_search', { text: 'ada' })
    const short = { connector: 'acme', type: 'issue', id: '1' }
    expect(structured['data']).toStrictEqual({
      hits: [
        {
          ...short,
          sharedType: 'person',
          title: `${'t'.repeat(199)}…`,
          url: 'https://x',
          snippet: `${'x'.repeat(299)}…`,
          updatedAt: '2026-01-01T00:00:00Z',
          score: 0,
        },
        short,
      ],
    })
    await run('biscuit_search', {
      text: 'a',
      limit: 3,
      connectors: ['acme'],
      type: 'person',
      shared: true,
    })
    await run('biscuit_search', { text: 'a', shared: false })
    const base = { search: 'a', order: 'relevance' }
    expect(calls).toStrictEqual([
      ['query', { ...base, search: 'ada', limit: 10 }, caller],
      ['query', { ...base, limit: 3, connectors: ['acme'], type: 'person', shared: true }, caller],
      ['query', { ...base, limit: 10 }, caller],
    ])
  })

  it('reads a record and its links', async () => {
    const ref = { connector: 'acme', type: 'issue', id: '1' }
    const { run, calls } = setup({}, { get: stored, links: [{ relation: 'mentions' }] })
    expect((await run('biscuit_get_record', ref)).structured['data']).toMatchObject({ id: '1' })
    expect((await run('biscuit_links', ref)).structured['data']).toEqual({
      links: [{ relation: 'mentions' }],
    })
    expect(calls).toEqual([
      ['get', ref, caller],
      ['links', ref, caller],
    ])
    expect((await setup().run('biscuit_get_record', ref)).code).toBe('NOT_FOUND')
  })

  it('lists the installs, and the grants of the caller only', async () => {
    const one = (id: string, more: object) => ({
      id,
      connector: 'acme',
      kind: 'install',
      account: `account ${id}`,
      status: 'live',
      scopes: ['x'],
      ...more,
    })
    const connections = [
      one('1', { accountLabel: 'One' }),
      one('2', { status: 'removed' }),
      one('3', { kind: 'user', userId: 'ada' }),
      one('4', { kind: 'user', userId: 'bob' }),
      one('5', { kind: 'user' }),
    ]
    const { run } = setup({}, { connections })
    const shown = (id: string, kind: string, accountLabel: string) => ({
      id,
      connector: 'acme',
      kind,
      accountLabel,
      status: 'live',
    })
    expect((await run('biscuit_list_connections')).structured['data']).toStrictEqual({
      connections: [shown('1', 'install', 'One'), shown('3', 'user', 'account 3')],
    })
    // A caller with no user id has no grant of a user.
    const agent = setup({ caller: { tenant: 't1' } }, { connections })
    expect((await agent.run('biscuit_list_connections')).structured['data']).toStrictEqual({
      connections: [shown('1', 'install', 'One')],
    })
  })
})

describe('rankActions', () => {
  const names = (list: ActionMeta[], query: string) =>
    rankActions(list, query).map(meta => meta.name)

  it('gives each action for a query with no word', () => {
    expect(names([action('b'), action('a')], ' .. ')).toEqual(['b', 'a'])
  })

  it('ranks by the words that match, then by where they match, then by name', () => {
    const list = [
      action('x.inside', { description: 'issue' }),
      action('x.title', { title: 'Issue' }),
      action('x.reissues'),
      action('x.issue'),
      action('w.issue'),
      action('v.issue', { deprecated: true }),
      action('x.two', { description: 'create an issue' }),
      action('x.none'),
    ]
    expect(names(list, 'issue create')).toEqual([
      'x.two',
      'w.issue',
      'x.issue',
      'v.issue',
      'x.reissues',
      'x.title',
      'x.inside',
    ])
    expect(names(list, ' X.Issue ')[0]).toBe('x.issue')
    expect(names([action('x.pullRequest'), action('x.pull')], 'request')).toEqual(['x.pullRequest'])
  })
})

describe('createToolNames with a hash that clashes', () => {
  const long = 'a.'.repeat(40)
  const hashed = (length: number) =>
    `${long.replaceAll('.', '_').slice(0, 63 - length)}_${stableHash(long).slice(0, length)}`

  it('uses a longer hash, and fails when no hash is free', () => {
    expect(createToolNames([long]).toolName(long)).toBe(hashed(8))
    expect(createToolNames([long], { reserved: [hashed(8)] }).toolName(long)).toBe(hashed(12))
    const two = [hashed(8), hashed(12)]
    expect(createToolNames([long, ...two]).toolName(long)).toBe(hashed(16))
    expect(() => createToolNames([long, ...two], { reserved: [hashed(16)] })).toThrow(
      `No unique tool name for: ${long}`,
    )
  })
})
