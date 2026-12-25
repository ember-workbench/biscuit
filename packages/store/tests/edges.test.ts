// Tests of the small branches, on a fake `Db`: it notes each statement and gives the rows that a
// test asks for. The statements themselves run on Postgres in postgres.test.ts.
import type { Connection } from '@biscuit-ts/core'
import { describe, expect, it, vi } from 'vitest'
import { pgDb, postgresStore } from '../src/index.js'
import type { Db, PgPoolLike, PostgresStoreOptions, Row } from '../src/index.js'
import { runMigrations } from '../src/migrations.js'
import { KEY } from './support/backends.js'

interface Sent {
  sql: string
  params: readonly unknown[]
  tx: boolean
}

type Rows = readonly Row[] | Error | undefined
/** Gives the rows of a statement. `undefined`: no row. */
type Answer = (sql: string, params: readonly unknown[]) => Rows

function fake(
  answer: Answer = () => undefined,
  options: Partial<PostgresStoreOptions> = {},
): { store: ReturnType<typeof postgresStore>; sent: Sent[]; db: Db } {
  const sent: Sent[] = []
  const make = (tx: boolean): Db => ({
    async query(sql, params = []) {
      sent.push({ sql: sql.replace(/\s+/g, ' ').trim(), params, tx })
      const rows = answer(sql, params)
      if (rows instanceof Error) throw rows
      return { rows: (rows ?? []) as never[] }
    },
    transaction: work => work(make(true)),
  })
  const db = make(false)
  return { store: postgresStore({ db, encryptionKey: KEY, ...options }), sent, db }
}

const has =
  (part: string, rows: Rows): Answer =>
  sql =>
    sql.includes(part) ? rows : undefined
const pgError = (code: string): Error => Object.assign(new Error(`pg ${code}`), { code })
const codeOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'no error',
    (error: { code?: unknown; message: string }) => error.code ?? error.message,
  )

const row = {
  id: 'c1',
  tenant: 't',
  connector: 'github',
  kind: 'user',
  user_id: null,
  account: 'a',
  account_label: null,
  status: 'live',
  scopes: [],
  meta: {},
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
}
const connection = { ...row, meta: undefined } as unknown as Connection
const secret = { accessToken: 'x' }
const ref = { connector: 'github', type: 'note', id: '1' }
const upsert = { op: 'upsert' as const, record: { ...ref, data: {} } }
const approval = {
  id: 'a',
  tenant: 't',
  action: 'x',
  input: null,
  connection_id: 'c',
  caller: { tenant: 't' },
  risk: 'write',
  state: 'pending',
  created_at: '2026-12-01T00:00:00Z',
}

describe('the options', () => {
  it('refuse a length of the vectors that is no positive whole number', () => {
    for (const embeddingDimensions of [0, 1.5, -1]) {
      expect(() => fake(undefined, { embeddingDimensions })).toThrow('positive whole number')
    }
    expect(() => fake(undefined, { embeddingDimensions: 3 })).not.toThrow()
  })
})

describe('the errors of the database', () => {
  it('become CONFLICT for a second connection or approval, and stay for the rest', async () => {
    const create = (code: string, table: string): Promise<unknown> => {
      const { store } = fake(has(`.${table} (`, pgError(code)))
      return table === 'connections'
        ? codeOf(store.createConnection(connection, secret))
        : codeOf(store.createApproval(approval as never))
    }
    expect(await create('23505', 'connections')).toBe('CONFLICT')
    expect(await create('23505', 'approvals')).toBe('CONFLICT')
    expect(await create('57014', 'connections')).toBe('57014')
    expect(await create('57014', 'approvals')).toBe('57014')
  })

  it('become NOT_FOUND for a write to a connection that is gone', async () => {
    const apply = (error: unknown): Promise<unknown> => {
      const { store } = fake(has('insert into "biscuit".records', error as Error))
      return codeOf(store.applyChanges(connection, [upsert]))
    }
    expect(await apply(pgError('23503'))).toBe('NOT_FOUND')
    expect(await apply(new Error('down'))).toBe('down')
    const { store } = fake()
    const state = { connectionId: 'c', resource: 'r', phase: 'poll' as const, records: 1 }
    expect(await codeOf(store.setSyncState(state))).toBe('NOT_FOUND')
    expect(await codeOf(store.setCredentials('c', secret))).toBe('NOT_FOUND')
    expect(await store.listSyncStates('c')).toEqual([])
    expect(await store.getCredentials('c')).toBeUndefined()
  })
})

describe('credentials', () => {
  it('are absent when the connection has none', async () => {
    const { store } = fake(has('select tenant from', [{ tenant: 't' }]))
    expect(await store.getCredentials('c')).toBeUndefined()
  })

  it('that another process sealed again at the same time do not count', async () => {
    const { store, sent } = fake(sql =>
      sql.includes('select connection_id, tenant') ? [{ connection_id: 'c', tenant: 't' }] : [],
    )
    expect(await store.reencryptCredentials()).toBe(0)
    expect(sent.map(item => item.tx)).toEqual([false, true])
  })
})

describe('row level security', () => {
  it('sets the tenant in the transaction of each call', async () => {
    const { store, sent } = fake(has('select tenant from', [{ tenant: 't' }]), {
      rowLevelSecurity: true,
    })
    await store.getConnection('t', 'c')
    await store.findConnections('github', 'a')
    await store.getSyncState('c', 'r')
    expect(sent.every(item => item.tx)).toBe(true)
    const settings = sent.filter(item => item.sql.includes('set_config'))
    expect(settings.map(item => item.params)).toEqual([
      ['t', 'off'],
      ['', 'on'],
      ['', 'on'],
      ['t', 'off'],
    ])
  })
})

describe('applyChanges', () => {
  it('writes nothing for no change, and takes the last change of a record', async () => {
    const { store, sent } = fake()
    expect(await store.applyChanges(connection, [])).toEqual([])
    expect(await store.applyChanges(connection, [{ op: 'refetch', ref }])).toEqual([])
    expect(sent).toEqual([])
    await store.applyChanges(connection, [upsert, { op: 'delete', ref }])
    expect(sent.map(item => item.sql.slice(0, 6))).toEqual(['update'])
  })

  it('removes the links and the vectors of a record that comes as deleted', async () => {
    const answer: Answer = sql => {
      if (sql.includes('insert into "biscuit".records')) return [{ ...ref, deleted: true }]
      if (sql.includes('pg_extension')) return [{ nspname: 'public' }]
      return sql.includes('to_regclass') ? [{ t: 'yes' }] : undefined
    }
    const embed = vi.fn(async () => [])
    const { store, sent } = fake(answer, { embed })
    const record = { ...upsert.record, deleted: true }
    expect(await store.applyChanges(connection, [{ op: 'upsert', record }])).toEqual([ref])
    expect(sent.slice(-2).map(item => item.sql.slice(0, 11))).toEqual([
      'with gone a',
      'delete from',
    ])
    expect(embed).not.toHaveBeenCalled()
  })
})

describe('embeddings', () => {
  const content = { ...ref, connection_id: 'c1', content: 'text', hash: 'h' }
  const vectorDb: Answer = sql => {
    if (sql.includes('pg_extension')) return [{ nspname: 'public' }]
    if (sql.includes('to_regclass')) return [{ t: 'yes' }]
    return sql.includes('as content') ? [content] : undefined
  }

  it('need the table, and look again after an error', async () => {
    const embed = async (): Promise<number[][]> => [[1]]
    expect(
      await fake(has('pg_extension', [{ nspname: 'p' }]), { embed }).store.semanticSearch(),
    ).toBe(false)
    expect(await fake(vectorDb).store.semanticSearch()).toBe(false)
    let fail = true
    const { store } = fake((sql, params) => (fail ? new Error('down') : vectorDb(sql, params)), {
      embed,
    })
    expect(await store.semanticSearch()).toBe(false)
    fail = false
    expect(await store.semanticSearch()).toBe(true)
  })

  it('refuse an answer of `embed` that has another shape', async () => {
    const pending = (vectors: unknown): Promise<unknown> =>
      codeOf(
        fake(vectorDb, { embed: async () => vectors as number[][] }).store.embedPending('t', 0),
      )
    for (const vectors of [[], [[]], ['x'], [[Number.NaN]], [[1], [2]]]) {
      expect(await pending(vectors), JSON.stringify(vectors)).toBe('INVALID')
    }
    expect(await pending([[1, 2]])).toBe('no error')
  })

  it('hide an error with no hook', async () => {
    const { store } = fake(vectorDb, { embed: () => Promise.reject(new Error('down')) })
    expect(await store.query('t', { search: 'x' }, {})).toEqual({ records: [] })
  })
})

describe('query', () => {
  const page = { limit: 1 }
  const found = {
    ...row,
    connection_id: 'c1',
    type: 'note',
    data: {},
    synced_at: '2026-12-01T00:00:00Z',
    sort_key: '2026-12-01T00:00:00.000000Z',
  }
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url')

  it('refuses a cursor whose keys changed', async () => {
    const { store } = fake(has('order by', [found, found]))
    const { cursor } = await store.query('t', page, {})
    const data = JSON.parse(Buffer.from(cursor!, 'base64url').toString()) as { k: unknown[] }
    expect(await codeOf(store.query('t', { ...page, cursor: encode(data) }, {}))).toBe('no error')
    for (const k of [
      'text',
      data.k.slice(1),
      [{}, ...data.k.slice(1)],
      ['2026-12-01', ...data.k.slice(1)],
      [5, ...data.k.slice(1)],
    ]) {
      const cursor = encode({ ...data, k })
      expect(await codeOf(store.query('t', { ...page, cursor }, {})), JSON.stringify(k)).toBe(
        'INVALID',
      )
    }
  })

  it('refuses a path with an empty part and a time that is not one', async () => {
    const { store } = fake()
    for (const path of ['', '.a', 'a.', 'a..b']) {
      expect(await codeOf(store.query('t', { where: { [path]: 1 } }, {})), path).toBe('INVALID')
    }
    expect(await codeOf(store.query('t', { updatedSince: 'soon' }, {}))).toBe('INVALID')
  })

  it('keeps the limit between 1 and 500, and the order of the caller', async () => {
    const { store, sent } = fake()
    const last = async (query: object): Promise<string> => {
      await store.query('t', query, {})
      return sent.at(-1)!.sql
    }
    expect(await last({})).toMatch(/order by sort_at desc.* limit 51$/)
    expect(await last({ limit: 0, order: 'relevance' })).toMatch(/order by sort_at desc.* limit 2$/)
    expect(await last({ limit: 9999, order: 'updated-asc' })).toMatch(/sort_at asc.* limit 501$/)
    expect(await last({ limit: 'x' })).toMatch(/limit 51$/)
    expect(await last({ search: ' ' })).toMatch(/order by sort_at desc/)
    expect(await last({ search: 'x' })).toMatch(/order by score desc, sort_at desc/)
    expect(await last({ search: 'x', order: 'updated-desc' })).toMatch(
      /, score from .*sort_at desc/,
    )
  })
})

describe('listSyncableConnections', () => {
  it('pages with a cursor, and refuses one that is not one', async () => {
    const { store, sent } = fake(has("status <> 'removed'", [row, { ...row, id: 'c2' }]))
    const first = await store.listSyncableConnections({ limit: 1 })
    expect(first.connections.map(item => item.id)).toEqual(['c1'])
    const next = await store.listSyncableConnections({ limit: 5, cursor: first.cursor! })
    expect(next).not.toHaveProperty('cursor')
    expect(sent.map(item => item.params)).toEqual([
      [null, 2],
      ['c1', 6],
    ])
    const encode = (value: string): string => Buffer.from(value).toString('base64url')
    for (const cursor of ['', encode('{'), encode('{}'), encode('[]'), encode('[5]')]) {
      expect(await codeOf(store.listSyncableConnections({ cursor })), cursor).toBe('INVALID')
    }
  })
})

describe('approvals', () => {
  it('write each field of the patch', async () => {
    const { store, sent } = fake(has('update', [approval]))
    await store.updateApproval('t', 'a', {
      reason: 'r',
      decidedBy: 'me',
      result: { ok: true },
      error: 'e',
      decidedAt: '2026-12-01',
    })
    expect(sent[0]!.sql).toContain(
      'set reason = $3, decided_by = $4, result = $5::jsonb, error = $6, ' +
        'decided_at = $7::timestamptz where tenant = $1 and id = $2 returning',
    )
    expect(sent[0]!.params.slice(2)).toEqual([
      'r',
      'me',
      '{"ok":true}',
      'e',
      '2026-12-01T00:00:00.000Z',
    ])
    expect(await codeOf(store.updateApproval('t', 'a', { decidedAt: 'soon' }))).toBe('INVALID')
  })

  it('give the row for an empty patch and for a second expiry, and an error for the rest', async () => {
    const at = (state: string): ReturnType<typeof fake>['store'] =>
      fake(has('select id, tenant, action', [{ ...approval, state }])).store
    expect((await at('approved').updateApproval('t', 'a', {})).state).toBe('approved')
    expect((await at('expired').updateApproval('t', 'a', { state: 'expired' })).state).toBe(
      'expired',
    )
    for (const [from, to] of [
      ['approved', 'expired'],
      ['expired', 'approved'],
    ] as const) {
      expect(await codeOf(at(from).updateApproval('t', 'a', { state: to }))).toBe('APPROVAL_STATE')
    }
    expect(await codeOf(fake().store.updateApproval('t', 'a', {}))).toBe('NOT_FOUND')
  })

  it('set the time of the decision, but not for a failure with no time', async () => {
    const { store, sent } = fake(has('update', [approval]))
    await store.updateApproval('t', 'a', { state: 'approved' })
    await store.updateApproval('t', 'a', { state: 'failed' })
    await store.updateApproval('t', 'a', { state: 'failed', decidedAt: '2026-12-01' })
    expect(sent.map(item => item.sql.includes('decided_at = coalesce('))).toEqual([
      true,
      false,
      true,
    ])
    expect(sent[1]!.params).toEqual(['t', 'a', 'failed', ['pending', 'approved']])
  })
})

describe('deliveries', () => {
  it('goes on when the leases or the old ids cannot be deleted', async () => {
    const { store } = fake((sql, params) => {
      if (sql.includes('.leases')) return new Error('no table')
      if (sql.includes('seen_at <')) return params[0] === 5 ? [{}, {}] : new Error('locked')
      return [{ claimed: 1 }]
    })
    expect(await store.purgeDeliveries(5)).toBe(2)
    for (let index = 1; index <= 501; index++) {
      expect(await store.claimDelivery('github', String(index))).toBe(true)
    }
  })
})

describe('migrations', () => {
  it('keep the policies of the embeddings when the store embeds no more', async () => {
    const run = async (names: string[], vector?: string): Promise<string> => {
      const { db, sent } = fake(
        has(
          'select name from',
          names.map(name => ({ name })),
        ),
      )
      const options = { schema: 'b', language: 'english', rowLevelSecurity: true }
      await runMigrations(db, { ...options, ...(vector === undefined ? {} : { vector }) })
      return sent.map(item => item.sql).join('\n')
    }
    const all = ['001_init', '002_leases', 'embeddings_001']
    expect(await run(all)).toContain('alter table "b".embeddings enable row level security')
    expect(await run(all, 'v')).not.toContain('create table "b"')
    expect(await run(all.slice(0, 2))).not.toContain('.embeddings')
    expect(await run([], 'v')).toContain('embedding "v".vector not null')
  })
})

describe('pgDb', () => {
  function pool(fail: Record<string, unknown> = {}) {
    const log: string[] = []
    const query = async (text: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
      log.push(text)
      if (text in fail) throw fail[text]
      return { rows: [params] }
    }
    const release = vi.fn()
    const made: PgPoolLike = {
      query,
      connect: async () => ({ query, release }),
      end: async () => void log.push('end'),
    }
    return { log, release, pool: made }
  }

  it('commits, and joins a nested transaction', async () => {
    const { log, release, pool: made } = pool()
    const db = pgDb(made)
    expect(await db.query('one', [1])).toEqual({ rows: [[1]] })
    const result = await db.transaction(tx =>
      tx.transaction(async inner => (await inner.query('two')).rows),
    )
    expect(result).toEqual([[]])
    expect(log).toEqual(['one', 'begin', 'two', 'commit'])
    expect(release).toHaveBeenCalledWith(undefined)
    await db.close?.()
    expect(log).not.toContain('end')
    await pgDb(made, { ownsPool: true }).close?.()
    expect(log).toContain('end')
  })

  it('rolls back, and drops a connection that cannot', async () => {
    const error = new Error('work')
    const failing = async (fail: Record<string, unknown>): Promise<unknown> => {
      const { release, pool: made } = pool(fail)
      await expect(
        pgDb(made).transaction(() => {
          throw error
        }),
      ).rejects.toBe(error)
      return release.mock.calls[0]![0]
    }
    expect(await failing({})).toBeUndefined()
    const broken = new Error('gone')
    expect(await failing({ rollback: broken })).toBe(broken)
    expect(await failing({ rollback: 'text' })).toEqual(new Error('rollback failed'))
  })
})
