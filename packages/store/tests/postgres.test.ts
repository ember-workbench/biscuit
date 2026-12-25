// What only the Postgres store has: migrations, sealed rows, key rotation, row level security,
// semantic search, the adapters. The contract itself is in conformance.test.ts.
import { randomBytes } from 'node:crypto'
import type { Connection, Credentials, MirrorRecord, Store } from '@biscuit-ts/core'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { StoreError, TENANT_TABLES, pgliteDb, postgresStore } from '../src/index.js'
import type { Db, Embed } from '../src/index.js'
import type { Backend } from './support/backends.js'
import {
  APP_ROLE,
  KEY,
  backends,
  dropSchema,
  newSchema,
  ownerStore,
  rlsStore,
} from './support/backends.js'

const SECRETS = ['access-token-plaintext', 'refresh-token-plaintext', 'webhook-token-plaintext']
const credentials: Credentials = {
  accessToken: SECRETS[0]!,
  refreshToken: SECRETS[1]!,
  extra: { webhook: SECRETS[2]! },
}
let ids = 0
const connect = (store: Store, tenant: string, connector = 'github'): Promise<Connection> =>
  store.createConnection(
    {
      id: `c-${process.pid}-${++ids}`,
      tenant,
      connector,
      kind: 'install',
      account: 'acme',
      status: 'live',
      scopes: [],
      meta: {},
    },
    credentials,
  )
const note = (id: string, title: string, text: string, extra: Partial<MirrorRecord> = {}) => ({
  op: 'upsert' as const,
  record: { connector: 'github', type: 'note', id, data: { id }, title, text, ...extra },
})
const codeOf = async (work: Promise<unknown>): Promise<string | undefined> => {
  try {
    await work
  } catch (error) {
    return error instanceof StoreError ? error.code : `other: ${String(error)}`
  }
  return undefined
}
const count = async (db: Db, sql: string, params: unknown[] = []) =>
  Number((await db.query<{ n: unknown }>(sql, params)).rows[0]!.n)

/** A fake model with four ideas. Texts about one idea get vectors that point the same way. */
const IDEAS = [
  ['cat', 'kitten', 'feline', 'pet'],
  ['car', 'engine', 'motor', 'vehicle'],
  ['bread', 'flour', 'bake', 'oven'],
  ['invoice', 'payment', 'tax', 'billing'],
]
const fakeEmbed: Embed = async texts =>
  texts.map(text => {
    const words = text.toLowerCase().split(/\W+/)
    return IDEAS.map(idea => words.filter(word => idea.includes(word)).length)
  })

for (const spec of backends()) {
  describe.skipIf(spec.skip !== undefined)(`postgresStore on ${spec.name}`, () => {
    let backend: Backend
    const schemas: string[] = []
    const owner = async (options: Parameters<typeof ownerStore>[1] = {}) => {
      const made = await ownerStore(backend, options)
      schemas.push(made.schema)
      return made
    }
    const withRls = async (options: Parameters<typeof rlsStore>[1] = {}) => {
      const made = await rlsStore(backend, options)
      schemas.push(made.schema)
      return made
    }

    beforeAll(async () => {
      backend = await spec.open()
      const { rows } = await backend.db.query<{ version: string }>('select version()')
      console.info(`[biscuit store] ${spec.name}: ${rows[0]!.version.split(' on ')[0]}`)
    })
    afterAll(async () => {
      for (const schema of schemas) await dropSchema(backend, schema)
      await backend?.close()
    })

    describe('migrations', () => {
      it('makes the tables and records each migration once', async () => {
        const { store, schema } = await owner()
        await store.migrate()
        await Promise.all([store.migrate(), store.migrate(), store.migrate()])
        const tables = await backend.db.query<{ table_name: string }>(
          `select table_name from information_schema.tables where table_schema = $1`,
          [schema],
        )
        expect(tables.rows.map(row => row.table_name).sort()).toEqual([
          'approvals',
          'biscuit_migrations',
          'connections',
          'credentials',
          'deliveries',
          'leases',
          'links',
          'records',
          'sync_state',
        ])
        const names = await backend.db.query<{ name: string }>(
          `select name from "${schema}".biscuit_migrations order by name`,
        )
        expect(names.rows.map(row => row.name)).toEqual(['001_init', '002_leases'])
        // Data stays over a second migrate.
        const connection = await connect(store, 't1')
        await store.migrate()
        expect(await store.getConnection('t1', connection.id)).toBeDefined()
      })

      it('has the indexes of the plan', async () => {
        const { schema } = await owner()
        const { rows } = await backend.db.query<{ indexname: string; indexdef: string }>(
          `select indexname, indexdef from pg_indexes where schemaname = $1 and tablename = 'records'`,
          [schema],
        )
        const defs = Object.fromEntries(rows.map(row => [row.indexname, row.indexdef]))
        expect(defs.records_search).toMatch(/using gin \(search\)/i)
        expect(defs.records_data).toMatch(/using gin \(data jsonb_path_ops\)/i)
        expect(defs.records_shared).toMatch(/\(tenant, shared_type, sort_at desc\)/i)
        expect(defs.records_type).toMatch(/\(tenant, connector, type, sort_at desc\)/i)
        expect(defs.records_updated).toMatch(/\(tenant, sort_at desc\)/i)
        expect(defs.records_pkey).toMatch(/\(tenant, connection_id, connector, type, id\)/i)
      })

      it('keeps two schemas apart in one database', async () => {
        const one = await owner()
        const two = await owner()
        const connection = await connect(one.store, 't1')
        expect(await two.store.getConnection('t1', connection.id)).toBeUndefined()
        expect(await one.store.claimDelivery('github', 'd1')).toBe(true)
        expect(await two.store.claimDelivery('github', 'd1')).toBe(true)
      })

      it('refuses a schema name that is not a plain SQL name', () => {
        for (const schema of ['Biscuit', 'a"; drop schema public; --', 'a.b', '', '1abc'])
          expect(() => postgresStore({ db: backend.db, encryptionKey: KEY, schema })).toThrow(
            StoreError,
          )
        expect(() =>
          postgresStore({ db: backend.db, encryptionKey: KEY, language: "english'); --" }),
        ).toThrow(StoreError)
      })

      it('refuses a weak or missing encryption key', () => {
        for (const encryptionKey of ['', 'short', '00'.repeat(32), undefined as never])
          expect(() => postgresStore({ db: backend.db, encryptionKey })).toThrow(/encryption key/i)
      })

      it('leaves a shared database open after close()', async () => {
        const { store } = await owner()
        await store.close()
        expect(await count(backend.db, 'select 1 as n')).toBe(1)
      })
    })

    describe('the Db adapters', () => {
      it('rolls a transaction back on a throw, and joins a nested one', async () => {
        const schema = newSchema()
        schemas.push(schema)
        await backend.db.query(`create schema "${schema}"`)
        await backend.db.query(`create table "${schema}".t (id int primary key)`)
        await expect(
          backend.db.transaction(async tx => {
            await tx.query(`insert into "${schema}".t values (1)`)
            await tx.transaction(inner => inner.query(`insert into "${schema}".t values (2)`))
            throw new Error('stop')
          }),
        ).rejects.toThrow('stop')
        expect(await count(backend.db, `select count(*) as n from "${schema}".t`)).toBe(0)
        const result = await backend.db.transaction(async tx => {
          await tx.query(`insert into "${schema}".t values (1)`)
          return tx.transaction(inner =>
            inner.query<{ n: unknown }>(`select count(*) as n from "${schema}".t`),
          )
        })
        expect(Number(result.rows[0]!.n)).toBe(1)
        // A failed statement leaves the adapter usable.
        await expect(backend.db.query('select 1/0')).rejects.toThrow()
        await expect(
          backend.db.transaction(tx => tx.query(`insert into "${schema}".t values (1)`)),
        ).rejects.toThrow()
        expect(await count(backend.db, `select count(*) as n from "${schema}".t`)).toBe(1)
      })
    })

    describe('credentials', () => {
      it('has no plaintext token in any column of any table', async () => {
        const { store, schema } = await owner()
        const connection = await connect(store, 't1')
        await store.setCredentials(connection.id, credentials)
        await store.setSyncState({
          connectionId: connection.id,
          resource: 'issues',
          phase: 'poll',
          records: 0,
        })
        const tables = await backend.db.query<{ table_name: string }>(
          `select table_name from information_schema.tables where table_schema = $1`,
          [schema],
        )
        let scanned = 0
        for (const { table_name } of tables.rows) {
          // The whole row as text. A bytea column shows as hex, so it is read as bytes too.
          const { rows } = await backend.db.query<{ row: string }>(
            `select t::text as row from "${schema}"."${table_name}" t`,
          )
          for (const { row } of rows) {
            scanned++
            for (const secret of SECRETS) {
              expect(row).not.toContain(secret)
              expect(row).not.toContain(Buffer.from(secret).toString('hex'))
              expect(row).not.toContain(Buffer.from(secret).toString('base64'))
            }
          }
        }
        expect(scanned).toBeGreaterThanOrEqual(3)
        const sealed = await backend.db.query<{ sealed: Uint8Array; key_id: string }>(
          `select sealed, key_id from "${schema}".credentials where connection_id = $1`,
          [connection.id],
        )
        const bytes = Buffer.from(sealed.rows[0]!.sealed)
        expect(bytes.length).toBeGreaterThan(40)
        for (const secret of [...SECRETS, 'accessToken', 'refreshToken'])
          expect(bytes.toString('latin1')).not.toContain(secret)
        expect(sealed.rows[0]!.key_id).toMatch(/^[0-9a-f]{16}$/)
        expect(await store.getCredentials(connection.id)).toEqual(credentials)
      })

      it('writes new bytes for each write of the same credentials', async () => {
        const { store, schema } = await owner()
        const connection = await connect(store, 't1')
        const read = async () =>
          Buffer.from(
            (
              await backend.db.query<{ sealed: Uint8Array }>(
                `select sealed from "${schema}".credentials where connection_id = $1`,
                [connection.id],
              )
            ).rows[0]!.sealed,
          )
        const first = await read()
        await store.setCredentials(connection.id, credentials)
        expect((await read()).equals(first)).toBe(false)
      })

      it('refuses sealed bytes that changed or that came from another row', async () => {
        const { store, schema } = await owner()
        const one = await connect(store, 't1')
        const two = await connect(store, 't1')
        await backend.db.query(
          `update "${schema}".credentials set sealed = (
             select sealed from "${schema}".credentials where connection_id = $1)
           where connection_id = $2`,
          [one.id, two.id],
        )
        expect(await codeOf(store.getCredentials(two.id))).toBe('CREDENTIALS_SEALED')
        await backend.db.query(
          `update "${schema}".credentials
           set sealed = set_byte(sealed, length(sealed) - 1, get_byte(sealed, length(sealed) - 1) # 1)
           where connection_id = $1`,
          [one.id],
        )
        expect(await codeOf(store.getCredentials(one.id))).toBe('CREDENTIALS_SEALED')
        await expect(store.setCredentials('no-such-connection', credentials)).rejects.toThrow(
          StoreError,
        )
      })

      for (const mode of ['plain', 'row level security'] as const) {
        it(`rotates the key and seals old rows again (${mode})`, async () => {
          const oldKey = randomBytes(32).toString('hex')
          const newKey = randomBytes(32).toString('base64')
          const make = mode === 'plain' ? owner : withRls
          const { store, schema } = await make({ encryptionKey: oldKey })
          const one = await connect(store, 't1')
          const two = await connect(store, 't2')
          const db = mode === 'plain' ? backend.db : backend.appDb
          const base = { db, schema, rowLevelSecurity: mode !== 'plain' }

          const onlyNew = postgresStore({ ...base, encryptionKey: newKey })
          expect(await codeOf(onlyNew.getCredentials(one.id))).toBe('CREDENTIALS_SEALED')

          const both = postgresStore({
            ...base,
            encryptionKey: { current: newKey, previous: [oldKey] },
          })
          expect(await both.getCredentials(one.id)).toEqual(credentials)
          expect(await both.reencryptCredentials()).toBe(2)
          expect(await both.reencryptCredentials()).toBe(0)
          expect(await onlyNew.getCredentials(one.id)).toEqual(credentials)
          expect(await onlyNew.getCredentials(two.id)).toEqual(credentials)
          expect(await codeOf(store.getCredentials(one.id))).toBe('CREDENTIALS_SEALED')
        })
      }
    })

    describe('row level security', () => {
      it('adds the policies, and the app role sees only the tenant that is set', async () => {
        const { store, schema } = await withRls()
        const a = await connect(store, 'tenant-a')
        const b = await connect(store, 'tenant-b')
        await store.applyChanges(a, [note('1', 'One', 'text'), note('2', 'Two', 'text')])
        await store.applyChanges(b, [note('3', 'Three', 'text')])
        await store.createApproval({
          id: 'ap-1',
          tenant: 'tenant-a',
          action: 'x.y.z',
          input: {},
          connectionId: a.id,
          caller: { tenant: 'tenant-a' },
          risk: 'write',
          state: 'pending',
          createdAt: new Date().toISOString(),
        })
        const policies = await backend.db.query<{ tablename: string }>(
          `select distinct tablename from pg_policies where schemaname = $1`,
          [schema],
        )
        expect(policies.rows.map(row => row.tablename).sort()).toEqual([...TENANT_TABLES].sort())
        const forced = await backend.db.query<{ n: unknown }>(
          `select count(*) as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = $1 and c.relrowsecurity and c.relforcerowsecurity`,
          [schema],
        )
        expect(Number(forced.rows[0]!.n)).toBe(TENANT_TABLES.length)

        const app = backend.appDb
        expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe(
          APP_ROLE,
        )
        const visible = (tenant: string | undefined, table: string) =>
          app.transaction(async tx => {
            if (tenant !== undefined)
              await tx.query(`select set_config('biscuit.tenant', $1, true)`, [tenant])
            return count(tx, `select count(*) as n from "${schema}".${table}`)
          })
        // No tenant set: no row of any tenant table, with no WHERE clause at all.
        for (const table of TENANT_TABLES) expect(await visible(undefined, table)).toBe(0)
        expect(await visible('tenant-a', 'records')).toBe(2)
        expect(await visible('tenant-b', 'records')).toBe(1)
        expect(await visible('tenant-c', 'records')).toBe(0)
        expect(await visible('tenant-a', 'connections')).toBe(1)
        expect(await visible('tenant-a', 'credentials')).toBe(1)
        expect(await visible('tenant-b', 'approvals')).toBe(0)
        // The owner of the tables in this test is a superuser, which no policy binds.
        expect(await count(backend.db, `select count(*) as n from "${schema}".records`)).toBe(3)
      })

      it('refuses a write into another tenant, and a write in system mode', async () => {
        const { store, schema } = await withRls()
        const a = await connect(store, 'tenant-a')
        await store.applyChanges(a, [note('1', 'One', 'text')])
        const app = backend.appDb
        const asTenant = <T>(tenant: string, system: boolean, work: (tx: Db) => Promise<T>) =>
          app.transaction(async tx => {
            await tx.query(
              `select set_config('biscuit.tenant', $1, true), set_config('biscuit.system', $2, true)`,
              [tenant, system ? 'on' : 'off'],
            )
            return work(tx)
          })
        const insert = (tx: Db) =>
          tx.query(
            `insert into "${schema}".approvals (tenant, id, action, connection_id, caller, risk, state, created_at)
             values ('tenant-a', 'forged', 'x', 'c', '{}', 'write', 'pending', now())`,
          )
        await expect(asTenant('tenant-b', false, insert)).rejects.toThrow(/row-level security/)
        await expect(asTenant('', true, insert)).rejects.toThrow(/row-level security/)
        // System mode reads each tenant, and changes no row.
        expect(
          await asTenant('', true, tx =>
            count(tx, `select count(*) as n from "${schema}".records`),
          ),
        ).toBe(1)
        const changed = await asTenant('', true, async tx => [
          (await tx.query(`update "${schema}".records set title = 'x' returning 1`)).rows.length,
          (await tx.query(`delete from "${schema}".records returning 1`)).rows.length,
          (await tx.query(`delete from "${schema}".credentials returning 1`)).rows.length,
        ])
        expect(changed).toEqual([0, 0, 0])
        const other = await asTenant('tenant-b', false, async tx => [
          (await tx.query(`update "${schema}".records set title = 'x' returning 1`)).rows.length,
          (await tx.query(`delete from "${schema}".records returning 1`)).rows.length,
        ])
        expect(other).toEqual([0, 0])
        expect(
          (await store.getRecord('tenant-a', { connector: 'github', type: 'note', id: '1' }))
            ?.title,
        ).toBe('One')
      })

      it('fails closed for a store that does not set the tenant', async () => {
        const { store, schema } = await withRls()
        const a = await connect(store, 'tenant-a')
        await store.applyChanges(a, [note('1', 'One', 'text')])
        const plain = postgresStore({ db: backend.appDb, encryptionKey: KEY, schema })
        expect(await plain.getConnection('tenant-a', a.id)).toBeUndefined()
        expect((await plain.query('tenant-a', {}, {})).records).toEqual([])
        expect(await plain.getCredentials(a.id)).toBeUndefined()
        await expect(plain.applyChanges(a, [note('2', 'Two', 'text')])).rejects.toThrow()
      })

      it('covers a table that a later migrate adds', async context => {
        if (!backend.vector) return context.skip()
        const { schema } = await withRls()
        const later = postgresStore({
          db: backend.db,
          encryptionKey: KEY,
          schema,
          rowLevelSecurity: true,
          embed: fakeEmbed,
        })
        await later.migrate()
        const policies = await backend.db.query<{ tablename: string }>(
          `select distinct tablename from pg_policies where schemaname = $1`,
          [schema],
        )
        expect(policies.rows.map(row => row.tablename)).toContain('embeddings')
      })
    })

    describe('query details', () => {
      it('refuses a cursor of another query, and a cursor that is not one', async () => {
        const { store } = await owner()
        const connection = await connect(store, 't1')
        await store.applyChanges(
          connection,
          Array.from({ length: 5 }, (_, index) => note(String(index), `Note ${index}`, 'text')),
        )
        const page = await store.query('t1', { limit: 2 }, {})
        expect(page.cursor).toBeDefined()
        // The limit can change between pages. The filter and the order cannot.
        expect(
          (await store.query('t1', { limit: 3, cursor: page.cursor! }, {})).records,
        ).toHaveLength(3)
        for (const query of [
          { type: 'note' },
          { order: 'updated-asc' as const },
          { search: 'note' },
          { where: { id: '1' } },
        ])
          expect(await codeOf(store.query('t1', { ...query, cursor: page.cursor! }, {}))).toBe(
            'INVALID',
          )
        expect(await codeOf(store.query('t2', { cursor: page.cursor! }, {}))).toBe('INVALID')
        for (const cursor of ['', 'garbage', 'e30', Buffer.from('[1]').toString('base64url')])
          expect(await codeOf(store.query('t1', { cursor }, {}))).toBe('INVALID')
      })

      it('keeps the order of records with times one microsecond apart', async () => {
        const { store, schema } = await owner()
        const connection = await connect(store, 't1')
        await store.applyChanges(
          connection,
          Array.from({ length: 6 }, (_, index) => note(String(index), `Note ${index}`, 'text')),
        )
        // A `Date` of JavaScript has milliseconds only. The cursor must keep the microseconds.
        await backend.db.query(
          `update "${schema}".records
           set updated_at = timestamptz '2026-03-01 00:00:00.123+00' + id::int * interval '1 microsecond'`,
        )
        const seen: string[] = []
        let cursor: string | undefined
        do {
          const page = await store.query('t1', { limit: 1, ...(cursor ? { cursor } : {}) }, {})
          seen.push(...page.records.map(record => record.id))
          cursor = page.cursor
        } while (cursor !== undefined)
        expect(seen).toEqual(['5', '4', '3', '2', '1', '0'])
      })

      it('reads an array index in a `where` path, and takes hostile input as data', async () => {
        const { store } = await owner()
        const connection = await connect(store, 't1')
        await store.applyChanges(connection, [
          {
            op: 'upsert',
            record: {
              connector: 'github',
              type: 'note',
              id: '1',
              data: { labels: [{ name: 'bug' }, { name: 'p1' }], n: null, s: "it's" },
              title: 'One',
            },
          },
          {
            op: 'upsert',
            record: { connector: 'github', type: 'note', id: '2', data: {}, title: 'Two' },
          },
        ])
        const found = async (query: Parameters<Store['query']>[1]) =>
          (await store.query('t1', query, {})).records.map(record => record.id)
        expect(await found({ where: { 'labels.1.name': 'p1' } })).toEqual(['1'])
        expect(await found({ where: { 'labels.0.name': 'p1' } })).toEqual([])
        expect(await found({ where: { n: null } })).toEqual(['1'])
        expect(await found({ where: { s: "it's" } })).toEqual(['1'])
        expect(await found({ where: { labels: [{ name: 'bug' }, { name: 'p1' }] } })).toEqual(['1'])
        expect(await codeOf(store.query('t1', { where: { 'a..b': 1 } }, {}))).toBe('INVALID')
        expect(await codeOf(store.query('t1', { updatedSince: 'not a time' }, {}))).toBe('INVALID')
        for (const hostile of ["'; drop table records; --", '$1', '") or true --', "' or ''='"]) {
          expect(await found({ type: hostile })).toEqual([])
          expect(await found({ connectors: [hostile] })).toEqual([])
          expect(await found({ ids: [hostile] })).toEqual([])
          expect(await found({ where: { [hostile]: hostile } })).toEqual([])
          expect(
            await found({ linkedTo: { connector: hostile, type: hostile, id: hostile } }),
          ).toEqual([])
          expect(await found({})).toHaveLength(2)
          expect((await store.query('t1', {}, { connections: [hostile] })).records).toEqual([])
          expect(
            (await store.query('t1', {}, { scopes: { [hostile]: [hostile] } })).records,
          ).toEqual([])
          await store.query('t1', { search: hostile }, {})
        }
        // Search text with operators that do not balance never throws.
        for (const search of ['"open quote', '-(', 'a OR', '   ', ':*', 'the'])
          await expect(store.query('t1', { search }, {})).resolves.toBeDefined()
        expect(await found({})).toHaveLength(2)
      })

      it('finds a word by its stem', async () => {
        const { store } = await owner()
        const connection = await connect(store, 't1')
        await store.applyChanges(connection, [
          note('1', 'Deploying the service', 'We deployed it on Friday.'),
          note('2', 'Lunch', 'Soup.'),
        ])
        const found = await store.query('t1', { search: 'deploy' }, {})
        expect(found.records.map(record => record.id)).toEqual(['1'])
        expect((await store.query('t1', { search: 'deploy -friday' }, {})).records).toEqual([])
        expect((await store.query('t1', { search: '"deployed it"' }, {})).records).toHaveLength(1)
      })

      it('stores text that Postgres cannot hold as it is', async () => {
        const { store } = await owner()
        const connection = await connect(store, 't1')
        const long = Array.from({ length: 60_000 }, (_, index) => `word${index}`).join(' ')
        const changed = await store.applyChanges(connection, [
          note('1', 'Nul\u0000 title', 'a\u0000b', { data: { s: 'x\u0000y' } }),
          note('2', 'Long', long),
          note('3', 'Bad time', 'text', { updatedAt: 'not a time' }),
          { op: 'upsert', record: { connector: 'github', type: 'note', id: '4', data: null } },
        ])
        expect(changed).toHaveLength(4)
        const ref = (id: string) => ({ connector: 'github', type: 'note', id })
        expect(await store.getRecord('t1', ref('1'))).toMatchObject({
          title: 'Nul title',
          text: 'ab',
          data: { s: 'xy' },
        })
        expect((await store.getRecord('t1', ref('2')))?.text).toHaveLength(long.length)
        expect((await store.getRecord('t1', ref('3')))?.updatedAt).toBeUndefined()
        expect((await store.getRecord('t1', ref('4')))?.data).toBeNull()
        expect((await store.query('t1', { search: 'word7' }, {})).records.map(r => r.id)).toEqual([
          '2',
        ])
      })

      it('stores half of a surrogate pair and a key with a NUL', async () => {
        const { store } = await owner()
        const connection = await connect(store, 'tenant-a')
        // A service that cuts a text at a fixed length can cut an emoji in two.
        const half = 'cut \ud83d'
        const bad = note('1', half, `${half}\ude80 and \ude80`, {
          data: { [`a\u0000b`]: half, list: [{ [`\ud83d`]: 1 }] },
        })
        await store.applyChanges(connection, [bad, note('2', 'good', 'good')])
        const record = await store.getRecord('tenant-a', {
          connector: 'github',
          type: 'note',
          id: '1',
        })
        expect(record).toMatchObject({
          title: 'cut \ufffd',
          text: 'cut \ud83d\ude80 and \ufffd',
          data: { ab: 'cut \ufffd', list: [{ '\ufffd': 1 }] },
        })
        const { records } = await store.query('tenant-a', { search: '\u0000good' }, {})
        expect(records.map(item => item.id)).toEqual(['2'])
      })

      it('does not write a row for an upsert that changes nothing', async () => {
        const { store, schema } = await owner()
        const connection = await connect(store, 't1')
        await store.applyChanges(connection, [note('1', 'One', 'text')])
        const xmin = () =>
          backend.db.query<{ x: string }>(`select xmin::text as x from "${schema}".records`)
        const before = (await xmin()).rows[0]!.x
        expect(await store.applyChanges(connection, [note('1', 'One', 'text')])).toEqual([])
        expect((await xmin()).rows[0]!.x).toBe(before)
      })

      it('keeps the links of a record that another connection still holds', async () => {
        const { store } = await owner()
        const one = await connect(store, 't1')
        const two = await connect(store, 't1')
        const a = { connector: 'github', type: 'note', id: '1' }
        const b = { connector: 'github', type: 'note', id: '2' }
        await store.applyChanges(one, [note('1', 'One', 'text'), note('2', 'Two', 'text')])
        await store.applyChanges(two, [note('1', 'One', 'text')])
        await store.putLinks('t1', [{ from: a, to: b, relation: 'mentions', source: 'url' }])
        await store.applyChanges(one, [{ op: 'delete', ref: a }])
        expect(await store.links('t1', a)).toHaveLength(1)
        expect((await store.getRecord('t1', a))?.deleted).toBeUndefined()
        await store.applyChanges(two, [{ op: 'delete', ref: a }])
        expect(await store.links('t1', a)).toHaveLength(0)
        expect(await store.getRecord('t1', a)).toBeUndefined()
      })
    })

    describe('deliveries', () => {
      it('purges old delivery ids', async () => {
        const { store } = await owner()
        expect(await store.claimDelivery('github', 'd1')).toBe(true)
        expect(await store.purgeDeliveries()).toBe(0)
        expect(await store.claimDelivery('github', 'd1')).toBe(false)
        // A cutoff in the future makes each row old.
        expect(await store.purgeDeliveries(-60_000)).toBe(1)
        expect(await store.claimDelivery('github', 'd1')).toBe(true)
        await expect(store.claimDelivery('', 'd1')).rejects.toThrow(StoreError)
      })

      it('purges as a side effect of many claims', async () => {
        const { store, schema } = await owner({ deliveryTtlMs: -60_000 })
        for (let index = 0; index < 500; index++) await store.claimDelivery('github', `d${index}`)
        // The claim number 500 purged the 499 before it.
        expect(await count(backend.db, `select count(*) as n from "${schema}".deliveries`)).toBe(1)
      })
    })

    describe('approvals', () => {
      it('gives the code INVALID to an approval state that is not one', async () => {
        const { store } = await owner()
        for (const state of ['done', 'constructor']) {
          const patch = store.updateApproval('tenant-a', 'a', { state: state as never })
          expect(await codeOf(patch), state).toBe('INVALID')
        }
      })

      it('gives the code APPROVAL_STATE to a second approve, and NOT_FOUND to an unknown id', async () => {
        const { store } = await owner()
        await store.createApproval({
          id: 'ap-1',
          tenant: 't1',
          action: 'x.y.z',
          input: undefined,
          connectionId: 'c',
          caller: { tenant: 't1' },
          risk: 'write',
          state: 'pending',
          createdAt: '2026-01-01T00:00:00Z',
        })
        const approved = await store.updateApproval('t1', 'ap-1', { state: 'approved' })
        expect(approved.decidedAt).toBeDefined()
        expect(approved.input).toBeUndefined()
        expect(await codeOf(store.updateApproval('t1', 'ap-1', { state: 'approved' }))).toBe(
          'APPROVAL_STATE',
        )
        expect(await codeOf(store.updateApproval('t1', 'ap-1', { state: 'pending' }))).toBe(
          'APPROVAL_STATE',
        )
        expect(await codeOf(store.updateApproval('t1', 'nope', { state: 'approved' }))).toBe(
          'NOT_FOUND',
        )
        expect(await codeOf(store.updateApproval('t1', 'nope', {}))).toBe('NOT_FOUND')
        // To expire twice is not an error: two readers can both find an old pending approval.
        await store.createApproval({ ...approved, id: 'ap-old', state: 'pending' })
        expect((await store.updateApproval('t1', 'ap-old', { state: 'expired' })).state).toBe(
          'expired',
        )
        expect((await store.updateApproval('t1', 'ap-old', { state: 'expired' })).state).toBe(
          'expired',
        )
        expect(await codeOf(store.updateApproval('t1', 'ap-old', { state: 'approved' }))).toBe(
          'APPROVAL_STATE',
        )
        // A patch cannot move an approval to another tenant or change what was asked.
        const same = await store.updateApproval('t1', 'ap-1', {
          tenant: 't2',
          action: 'other',
          id: 'ap-2',
        })
        expect(same).toMatchObject({ id: 'ap-1', tenant: 't1', action: 'x.y.z' })
        expect(await codeOf(store.createApproval({ ...approved }))).toBe('CONFLICT')
      })
    })

    describe('semantic search', () => {
      it('uses full-text search only when the store has no `embed`', async () => {
        const { store } = await owner()
        expect(await store.semanticSearch()).toBe(false)
        expect(await store.embedPending('t1')).toBe(0)
      })

      it.runIf(spec.name === 'postgres')(
        'degrades to full-text search when the server has no pgvector',
        async context => {
          if (backend.vector) return context.skip()
          const errors: unknown[] = []
          const { store, schema } = await owner({
            embed: fakeEmbed,
            onEmbedError: e => errors.push(e),
          })
          expect(await store.semanticSearch()).toBe(false)
          const connection = await connect(store, 't1')
          await store.applyChanges(connection, [note('1', 'Kitten care', 'Feed the cat.')])
          expect((await store.query('t1', { search: 'cat' }, {})).records).toHaveLength(1)
          expect((await store.query('t1', { search: 'feline' }, {})).records).toEqual([])
          expect(errors).toEqual([])
          const names = await backend.db.query<{ name: string }>(
            `select name from "${schema}".biscuit_migrations`,
          )
          expect(names.rows.map(row => row.name)).toEqual(['001_init', '002_leases'])
        },
      )

      for (const mode of ['plain', 'row level security'] as const) {
        it(`blends the vector with the text rank (${mode})`, async context => {
          if (!backend.vector) return context.skip()
          const make = mode === 'plain' ? owner : withRls
          const { store, schema } = await make({ embed: fakeEmbed, embeddingDimensions: 4 })
          expect(await store.semanticSearch()).toBe(true)
          const mine = await connect(store, 't1')
          const theirs = await connect(store, 't2')
          await store.applyChanges(mine, [
            note('cat', 'Kitten care', 'How to feed a small cat.', { scope: 'pets' }),
            note('car', 'Engine repair', 'Fix the motor of a car.', { scope: 'garage' }),
            note('bread', 'Sourdough', 'Flour, water and a hot oven.', { scope: 'kitchen' }),
            note('mixed', 'A feline in the garage', 'It sat on the engine.', { scope: 'garage' }),
            { op: 'upsert', record: { connector: 'github', type: 'note', id: 'empty', data: {} } },
          ])
          await store.applyChanges(theirs, [note('other', 'Pet shop', 'A kitten and a cat.')])
          expect(await count(backend.db, `select count(*) as n from "${schema}".embeddings`)).toBe(
            5,
          )

          const search = async (text: string, visibility = {}) =>
            (await store.query('t1', { search: text }, visibility)).records.map(r => r.id)
          // No record has the word "pet". The vector finds the records about cats.
          expect(await search('pet')).toEqual(['cat', 'mixed'])
          // "feline" is in one title: the text rank puts that record first.
          expect(await search('feline')).toEqual(['mixed', 'cat'])
          expect(await search('vehicle')).toEqual(['car', 'mixed'])
          // The filters of the query and the visibility bind the vector matches too.
          expect(await search('pet', { scopes: { github: ['pets'] } })).toEqual(['cat'])
          expect(await search('pet', { connections: [theirs.id] })).toEqual([])
          expect((await store.query('t2', { search: 'pet' }, {})).records.map(r => r.id)).toEqual([
            'other',
          ])
          const scored = await store.query('t1', { search: 'feline' }, {})
          expect(scored.records[0]!.score).toBeGreaterThan(scored.records[1]!.score!)
          // Pages by relevance stay in order.
          const first = await store.query('t1', { search: 'feline', limit: 1 }, {})
          const second = await store.query(
            't1',
            { search: 'feline', limit: 1, cursor: first.cursor! },
            {},
          )
          expect([first.records[0]!.id, second.records[0]!.id]).toEqual(['mixed', 'cat'])
          expect(second.cursor).toBeUndefined()

          // A change of the text makes a new vector. A deleted record loses its vector.
          await store.applyChanges(mine, [
            note('bread', 'Cat bed', 'A warm place for a kitten.', { scope: 'kitchen' }),
            { op: 'delete', ref: { connector: 'github', type: 'note', id: 'cat' } },
          ])
          expect(await search('pet')).toEqual(['bread', 'mixed'])
          expect(await count(backend.db, `select count(*) as n from "${schema}".embeddings`)).toBe(
            4,
          )
          const index = await backend.db.query(
            `select 1 from pg_indexes where schemaname = $1 and indexname = 'embeddings_hnsw'`,
            [schema],
          )
          expect(index.rows).toHaveLength(1)
        })
      }

      it('keeps the write and the search when `embed` fails, and embeds later', async context => {
        if (!backend.vector) return context.skip()
        const errors: unknown[] = []
        let broken = true
        const embed: Embed = texts =>
          broken ? Promise.reject(new Error('model down')) : fakeEmbed(texts)
        const { store, schema } = await owner({ embed, onEmbedError: e => errors.push(e) })
        const connection = await connect(store, 't1')
        const changed = await store.applyChanges(connection, [
          note('cat', 'Kitten care', 'How to feed a small cat.'),
          note('car', 'Engine repair', 'Fix the motor of a car.'),
        ])
        expect(changed).toHaveLength(2)
        expect(errors).toHaveLength(1)
        expect((await store.query('t1', { search: 'kitten' }, {})).records.map(r => r.id)).toEqual([
          'cat',
        ])
        expect(errors).toHaveLength(2)
        expect(await count(backend.db, `select count(*) as n from "${schema}".embeddings`)).toBe(0)
        broken = false
        expect(await store.embedPending('t1')).toBe(2)
        expect(await store.embedPending('t1')).toBe(0)
        expect((await store.query('t1', { search: 'pet' }, {})).records.map(r => r.id)).toEqual([
          'cat',
        ])
      })
    })
  })
}

describe('pgliteDb', () => {
  it('needs no pgvector: a store with `embed` on a plain PGlite uses full-text search', async () => {
    const pglite = new PGlite()
    const store = postgresStore({
      db: pgliteDb(pglite, { ownsDatabase: true }),
      encryptionKey: KEY,
      embed: fakeEmbed,
    })
    await store.migrate()
    expect(await store.semanticSearch()).toBe(false)
    const connection = await connect(store, 't1')
    await store.applyChanges(connection, [note('1', 'Kitten care', 'Feed the cat.')])
    expect((await store.query('t1', { search: 'cat' }, {})).records).toHaveLength(1)
    expect((await store.query('t1', { search: 'pet' }, {})).records).toEqual([])
    // The default schema is `biscuit`.
    const { rows } = await pglite.query(`select count(*)::int as n from biscuit.records`)
    expect(rows).toEqual([{ n: 1 }])
    await store.close()
    expect(pglite.closed).toBe(true)
  })
})
