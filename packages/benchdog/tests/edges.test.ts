// One case for each small branch: an answer of Benchdog with a missing or a bad part.
import { harness, reply, type FakeService } from '@biscuit-ts/test-support'
import { describe, expect, it } from 'vitest'
import {
  approvalToRecord,
  authorize,
  baseUrlOf,
  benchdog,
  describeEntry,
  entryChanges,
  flagSetToRecords,
  flagToRecord,
  MAX_TAIL_PAGES,
  withoutChannelSecrets,
} from '../src/index.js'
import { ACCOUNT, BASE_URL, benchdogRoutes, entry, world } from './fake-benchdog.js'

const connection = { meta: { baseUrl: BASE_URL } }

describe('identify', () => {
  const connect = async (
    me: unknown,
    settings: Record<string, string> = {},
    accessToken = 'a-token-of-the-host',
  ) => {
    const h = await harness(benchdog, {
      connection: false,
      serviceOptions: { baseUrl: BASE_URL },
      settings: { baseUrl: BASE_URL, ...settings },
      routes: service => service.on('GET', '/me', me as object),
    })
    return h.biscuit.connections.createWithToken('benchdog', {
      caller: h.caller,
      credentials: { accessToken },
    })
  }

  it.each<[string, unknown, object]>([
    ['403', reply({}, { status: 403 }), { code: 'NEEDS_REAUTH', status: 403 }],
    ['500', reply({}, { status: 500 }), { code: 'UPSTREAM', status: 500 }],
    ['no user', { user: { id: '' } }, { code: 'UPSTREAM' }],
    ['a list', [], { code: 'UPSTREAM' }],
    ['no JSON', reply('x', { headers: { 'content-type': 'text/plain' } }), { code: 'UPSTREAM' }],
    [
      'no answer',
      () => {
        throw new Error('net')
      },
      { message: 'Benchdog: GET /me got no response.' },
    ],
  ])('GET /me gives %s', async (_name, me, error) => {
    await expect(connect(me)).rejects.toMatchObject(error)
  })

  it('refuses a bad header name and an empty token', async () => {
    await expect(connect({}, { authHeader: 'a b' })).rejects.toThrow('is not a header name')
    await expect(connect({}, {}, '')).rejects.toThrow('the token is missing')
  })

  it('takes a user with no name and no roles', async () => {
    const found = await connect({ user: { id: 'u1' }, roles: { staging: 1 } })
    expect(found).toMatchObject({ accountLabel: `u1 at ${ACCOUNT}`, scopes: [] })
    expect(found.meta).toMatchObject({ roles: {} })
    expect(found.meta).not.toHaveProperty('userName')
    expect((await connect({ user: { id: 'u1' } })).scopes).toEqual([])
  })
})

it('needs a base URL and a token on a connection', () => {
  const none = { meta: {} } as Parameters<typeof baseUrlOf>[0]
  expect(() => baseUrlOf(none)).toThrow('no `meta.baseUrl`')
  const headers = new Headers()
  authorize({ url: new URL(BASE_URL), headers }, {}, none)
  expect([...headers]).toEqual([])
})

describe('records', () => {
  it('writes each part of a flag in its text', () => {
    const flag = {
      key: 'a',
      enabled: false,
      type: 'boolean',
      owner: 'me',
      tags: ['x', 'y'],
      gates: { percentageOfActors: 1, percentageOfTime: 2, groups: ['g', 'h'] },
    }
    expect(flagToRecord('dev', flag).text).toBe(
      'Flag a in dev. disabled. type boolean. owner me. tags x, y. 1% of actors. 2% of time. groups g, h',
    )
    expect(flagToRecord('dev', { key: 'a', tags: [], gates: { groups: [] } }).text).toBe(
      'Flag a in dev',
    )
  })

  it('reads a flag set with missing parts', () => {
    expect(flagSetToRecords('dev', 1)).toEqual([])
    expect(flagSetToRecords('dev', {})).toEqual([])
    expect(flagSetToRecords('dev', { flags: { a: 1 }, segments: { s: 1 } })).toHaveLength(1)
  })

  it('describes an entry with no actor, no name and no reason', () => {
    const base = { action: 'x', environment: 'dev', flag: 'f' }
    expect(describeEntry(base)).toBe('unknown: x f in dev')
    expect(describeEntry({ ...base, actor: { id: 'u' }, reason: 'r' })).toBe(
      'u: x f in dev. Reason: r',
    )
  })

  it('reads both shapes of an approval', () => {
    const base = { id: '1', environment: 'dev', state: 'pending', requestedBy: 'u' }
    expect(approvalToRecord(base).title).toBe('change')
    const documented = { ...base, reason: 'r', change: { operation: 'put', key: 'k' } }
    expect(approvalToRecord(documented)).toMatchObject({
      title: 'put k',
      text: 'u asks for put k in dev (pending). Reason: r',
    })
    expect(approvalToRecord({ ...base, change: { kind: 'segment', name: 'n' } }).title).toBe(
      'segment n',
    )
  })

  it.each<[string, object, string[]]>([
    ['a new flag', { flag: 'f', after: {} }, ['upsert']],
    ['a flag with no state', { flag: 'f' }, ['refetch']],
    ['a flag that is gone', { flag: 'f', before: {} }, ['delete']],
    ['a delete', { flag: 'f', action: 'flag.delete' }, ['delete']],
    ['a new segment', { segment: 's', after: { expression: 1 } }, ['upsert']],
    ['a segment with no expression', { segment: 's', after: {} }, ['delete']],
    ['no target', { flag: '', segment: '' }, []],
  ])('entryChanges: %s', (_name, over, ops) => {
    const changes = entryChanges({ ...entry('dev', 1), at: 'x', ...over })
    expect(changes.map(change => change.op)).toEqual(ops)
  })

  it('withoutChannelSecrets leaves other values as they are', () => {
    expect(withoutChannelSecrets(1)).toBe(1)
    expect(withoutChannelSecrets({ a: 1 })).toEqual({ a: 1 })
  })
})

describe('sync', () => {
  const setup = async (
    routes: (service: FakeService) => void = () => undefined,
    settings: Record<string, number> = {},
  ) => {
    const state = world()
    const h = await harness(benchdog, {
      connection,
      settings: { auditPageSize: 1, backfillDays: 0, ...settings },
      http: { maxRetries: 0 },
      routes(service) {
        benchdogRoutes(service, state)
        routes(service)
      },
    })
    const fetch = (name: string, type: string, id: string) =>
      benchdog.sync
        ?.find(resource => resource.name === name)
        ?.fetch?.(h.context(), { connector: 'benchdog', type, id })
    return { h, state, fetch }
  }

  it('reads the whole flag set when too many entries are new', async () => {
    const { h, state } = await setup()
    const backfill = await h.sync('flags')
    for (let seq = 6; seq <= 6 + MAX_TAIL_PAGES; seq += 1) {
      state.audit.production?.push(
        entry('production', seq, { flag: 'gone', action: 'flag.delete' }),
      )
    }
    const poll = await h.sync('flags', { cursor: backfill.pages.at(-1)?.nextPoll as string })
    expect(poll.records.map(record => record.id)).toEqual([
      'production/new-checkout',
      'production/staff',
    ])
    expect(poll.changes).toHaveLength(2 + MAX_TAIL_PAGES)
    expect(JSON.parse(poll.pages.at(-1)?.nextPoll ?? '{}').seqs.production).toBe(6 + MAX_TAIL_PAGES)
  })

  it.each(['flags', 'audit'])('%s: has nothing to do with no environment', async name => {
    const { h, state } = await setup()
    state.environments = []
    const run = await h.sync(name)
    expect(run).toMatchObject({ done: true, changes: [] })
  })

  it.each(['flags', 'audit', 'approvals'])('%s: throws for a fault of the host', async name => {
    const fault = (service: FakeService) =>
      service.on('GET', '/environments/{env}/{rest+}', reply({}, { status: 500 }))
    const { h } = await setup(fault)
    await expect(h.sync(name)).rejects.toMatchObject({ code: 'UPSTREAM', status: 500 })
  })

  it('audit: skips an environment with no access', async () => {
    const { h, state } = await setup()
    state.forbidden.add('staging')
    const run = await h.sync('audit')
    expect(run.records.map(record => record.scope)).toEqual(Array(5).fill('production'))
  })

  it('audit: stops at the age of the settings, and keeps an entry with no time', async () => {
    const { h, state } = await setup(undefined, { backfillDays: 1, auditPageSize: 10 })
    const now = new Date().toISOString()
    state.audit = {
      staging: [
        entry('staging', 1, { at: '2020-01-01T00:00:00Z' }),
        entry('staging', 2, { at: now }),
      ],
      production: [entry('production', 1, { at: null })],
    }
    const run = await h.sync('audit')
    expect(run.records.map(record => record.id)).toEqual(['staging/2', 'production/1'])
  })

  it('audit: reads answers with no entries', async () => {
    const { h } = await setup(service =>
      service.on(
        'GET',
        '/environments/{env}/audit',
        reply('x', { headers: { 'content-type': 'text/plain' } }),
      ),
    )
    expect(await h.sync('audit')).toMatchObject({ done: true, changes: [] })
    expect(await h.sync('flags')).toMatchObject({ done: true })
  })

  it('fetch: gives nothing for a bad id, a missing record and a refused read', async () => {
    const { state, fetch } = await setup()
    expect(await fetch('flags', 'flag', 'noslash')).toBeUndefined()
    expect(await fetch('flags', 'segment', 'staging/none')).toBeUndefined()
    expect(await fetch('audit', 'audit_entry', 'staging/x')).toBeUndefined()
    expect(await fetch('audit', 'audit_entry', 'noslash')).toBeUndefined()
    expect(await fetch('audit', 'audit_entry', 'staging/99')).toBeUndefined()
    expect(await fetch('environments', 'environment', 'none')).toBeUndefined()
    state.forbidden.add('staging')
    expect(await fetch('flags', 'flag', 'staging/dark-mode')).toBeUndefined()
    expect(await fetch('audit', 'audit_entry', 'staging/1')).toBeUndefined()
  })

  it('fetch: throws for a fault of the host', async () => {
    const { fetch } = await setup(service =>
      service.on('GET', '/environments/{env}/{rest+}', reply({}, { status: 500 })),
    )
    await expect(fetch('flags', 'flag', 'staging/a')).rejects.toMatchObject({ status: 500 })
    await expect(fetch('audit', 'audit_entry', 'staging/1')).rejects.toMatchObject({ status: 500 })
  })

  it('reads a cursor with no index, and a pending list that is no list', async () => {
    const { h } = await setup()
    const cursor = JSON.stringify({ phase: 'backfill', envs: ['staging'], seqs: {} })
    expect((await h.sync('flags', { cursor })).records).toHaveLength(2)
    const approvals = await h.sync('approvals', { cursor: '{"pending":1}' })
    expect(approvals.changes.map(change => change.op)).toEqual(['upsert'])
    expect((await h.sync('approvals', { cursor: '{' })).changes).toHaveLength(1)
  })
})

it('benchdog.flags.get gives no etag when Benchdog sends none', async () => {
  const h = await harness(benchdog, {
    connection,
    routes: service => service.on('GET', '/environments/{env}/flags/{key}', { key: 'a' }),
  })
  const { signal } = new AbortController()
  const options = { signal }
  expect(await h.run('benchdog.flags.get', { env: 'staging', key: 'a' }, options)).toEqual({
    flag: { key: 'a' },
  })
})
