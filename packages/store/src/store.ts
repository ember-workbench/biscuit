// The Postgres implementation of the `Store` contract of `@biscuit-ts/core`.
//
// Tenancy: each tenant table has a `tenant` column, and each statement on such a table filters
// by it. A method with no tenant argument (`getCredentials`, the sync state methods) first reads
// the tenant of the connection id, then filters by that tenant. Three statements cross tenants
// on purpose, and each is a read: `findConnections` (a webhook has no tenant yet), the lookup of
// the tenant of a connection id, the row list of `reencryptCredentials`, and
// `listSyncableConnections` (the worker serves each tenant). `deliveries` has no tenant: a
// delivery id belongs to a service, and the webhook has no tenant yet. `leases` has none either:
// a lease key names a job.
import { createHash, randomUUID } from 'node:crypto'
import type {
  Approval,
  Change,
  Connection,
  Credentials,
  Json,
  Lease,
  Link,
  MirrorRecord,
  QueryPage,
  RecordRef,
  Store,
  StoredRecord,
  SyncState,
} from '@biscuit-ts/core'
import { isArray, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import type { EncryptionKeyInput } from './crypto.js'
import { encryptionKeys, openCredentials, sealCredentials } from './crypto.js'
import type { Db, Row } from './db.js'
import { StoreError } from './errors.js'
import { runMigrations, sqlName, vectorSchema } from './migrations.js'

/** Turns texts into vectors, one for each text, in the same order. */
export type Embed = (texts: string[]) => Promise<number[][]>

export interface PostgresStoreOptions {
  readonly db: Db
  /** 32 random bytes as base64 or hex, or `{ current, previous }` to rotate. */
  readonly encryptionKey: EncryptionKeyInput
  /** The schema of the tables. Default `biscuit`. */
  readonly schema?: string
  /**
   * `true`: `migrate` adds row level security policies on `biscuit.tenant`, and the store sets
   * it in a transaction for each call. Keep the value the same for the life of the database.
   */
  readonly rowLevelSecurity?: boolean
  /** With the pgvector extension: the store keeps an embedding for each record and uses it in search. */
  readonly embed?: Embed
  /** The length of each vector. With it, `migrate` makes an HNSW index. */
  readonly embeddingDimensions?: number
  /** The text search configuration of the `search` column. Set it before the first `migrate`. Default `english`. */
  readonly language?: string
  readonly semantic?: {
    /** The part of the score that comes from the vector, 0 to 1. Default 0.5. */
    readonly weight?: number
    /** How many nearest records the vector search adds to the text matches. Default 100. */
    readonly candidates?: number
    /** A nearest record needs more than this cosine similarity. Default 0. */
    readonly minSimilarity?: number
  }
  /** Gets each error of `embed`. A failed embedding never fails a write or a query. */
  readonly onEmbedError?: (error: unknown) => void
  /** `claimDelivery` forgets a delivery id after this time. Default 7 days. */
  readonly deliveryTtlMs?: number
}

export interface PostgresStore extends Store {
  /** Makes or updates the tables. Safe to call at each start, from each process. */
  migrate(): Promise<void>
  /** Closes the database, when the adapter owns it. */
  close(): Promise<void>
  releaseDelivery(connector: string, deliveryId: string): Promise<void>
  /**
   * Takes the lease of a key. The expiry uses the clock of the database, so the clocks of the
   * processes do not matter. See `Store.lease` of `@biscuit-ts/core`.
   */
  lease(key: string, ttlMs: number): Promise<Lease | undefined>
  /** The connections of each tenant that are not removed, in pages. Server code only. */
  listSyncableConnections(options?: {
    limit?: number
    cursor?: string
  }): Promise<{ connections: readonly Connection[]; cursor?: string }>
  /** Deletes delivery ids older than `olderThanMs` (default: `deliveryTtlMs`). Returns the count. */
  purgeDeliveries(olderThanMs?: number): Promise<number>
  /** Seals each credentials row again that an earlier key sealed. Returns the count. */
  reencryptCredentials(): Promise<number>
  /** `true` when the store keeps embeddings: `embed` is set, and the database has pgvector and the table. */
  semanticSearch(): Promise<boolean>
  /** Embeds records of a tenant that have no current embedding. Returns the count. */
  embedPending(tenant: string, limit?: number): Promise<number>
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500
const BATCH = 500
const EMBED_BATCH = 64
const EMBED_CHARS = 8000
const DAY_MS = 86_400_000
const PURGE_EVERY = 500

type ApprovalState = Approval['state']
/** The states that a change of state can start from. A second approve finds no row. */
const TRANSITIONS: Readonly<Record<ApprovalState, readonly ApprovalState[]>> = {
  pending: [],
  approved: ['pending'],
  rejected: ['pending'],
  expired: ['pending'],
  failed: ['pending', 'approved'],
}

function leaseTtl(ttlMs: unknown): number {
  if (!isNumber(ttlMs) || !Number.isFinite(ttlMs) || ttlMs <= 0)
    throw new StoreError('INVALID', 'The ttl of a lease must be a number above 0.')
  return ttlMs
}

function need(tenant: unknown): string {
  if (!isString(tenant) || tenant === '')
    throw new StoreError('TENANT_REQUIRED', 'The store needs a tenant for each call.')
  return tenant
}

function iso(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/** An ISO time for a parameter, or `null` when there is none or it does not parse. */
const time = (value: string | undefined): string | null => iso(value) ?? null

function requireTime(value: string, what: string): string {
  const parsed = iso(value)
  if (parsed === undefined) throw new StoreError('INVALID', `${what} is not a time.`)
  return parsed
}

/**
 * Text that Postgres can hold: no NUL character, and no half of a surrogate pair. A service that
 * cuts a text at a fixed length can cut an emoji in two.
 */
const clean = (value: string): string =>
  value.replaceAll('\u0000', '').replace(/\p{Surrogate}/gu, '\ufffd')

/** JSON for a `jsonb` parameter, with clean texts and clean keys. */
const json = (value: unknown): string | null => {
  const text = JSON.stringify(value, (_key, item: unknown) => {
    if (isString(item)) return clean(item)
    if (!isPlainObject(item) || Object.keys(item).every(key => clean(key) === key)) return item
    return Object.fromEntries(Object.entries(item).map(([key, inner]) => [clean(key), inner]))
  })
  return text === undefined ? null : text
}

const text = (value: string | undefined): string | null =>
  value === undefined ? null : clean(value)

const pgCode = (error: unknown): unknown =>
  error instanceof Error ? (error as { code?: unknown }).code : undefined

const refKey = (ref: RecordRef) => JSON.stringify([ref.connector, ref.type, ref.id])
const refOf = (row: Row): RecordRef => ({
  connector: row.connector as string,
  type: row.type as string,
  id: row.id as string,
})

function toConnection(row: Row): Connection {
  return {
    id: row.id as string,
    tenant: row.tenant as string,
    connector: row.connector as string,
    kind: row.kind as Connection['kind'],
    ...(row.user_id === null ? {} : { userId: row.user_id as string }),
    account: row.account as string,
    ...(row.account_label === null ? {} : { accountLabel: row.account_label as string }),
    status: row.status as Connection['status'],
    scopes: row.scopes as string[],
    meta: row.meta as Connection['meta'],
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  }
}

const optional = <K extends string, V>(key: K, value: unknown): { [P in K]?: V } =>
  value === null || value === undefined ? {} : ({ [key]: value } as { [P in K]: V })

function toRecord(row: Row, scored: boolean): StoredRecord {
  return {
    tenant: row.tenant as string,
    connectionId: row.connection_id as string,
    connector: row.connector as string,
    type: row.type as string,
    id: row.id as string,
    data: row.data as Json,
    ...optional<'url', string>('url', row.url),
    ...optional<'title', string>('title', row.title),
    ...optional<'text', string>('text', row.text),
    ...optional<'scope', string>('scope', row.scope),
    ...optional<'shared', NonNullable<MirrorRecord['shared']>>('shared', row.shared),
    ...optional<'updatedAt', string>('updatedAt', iso(row.updated_at)),
    ...(row.deleted === true ? { deleted: true } : {}),
    syncedAt: iso(row.synced_at)!,
    ...(scored ? { score: Number(row.score) } : {}),
  }
}

function toLink(row: Row): Link {
  return {
    from: {
      connector: row.from_connector as string,
      type: row.from_type as string,
      id: row.from_id as string,
    },
    to: {
      connector: row.to_connector as string,
      type: row.to_type as string,
      id: row.to_id as string,
    },
    relation: row.relation as string,
    source: row.source as string,
  }
}

function toSyncState(row: Row): SyncState {
  return {
    connectionId: row.connection_id as string,
    resource: row.resource as string,
    ...optional<'cursor', string>('cursor', row.cursor),
    phase: row.phase as SyncState['phase'],
    ...optional<'lastRunAt', string>('lastRunAt', iso(row.last_run_at)),
    ...optional<'nextRunAt', string>('nextRunAt', iso(row.next_run_at)),
    ...optional<'error', string>('error', row.error),
    records: Number(row.records),
  }
}

function toApproval(row: Row): Approval {
  return {
    id: row.id as string,
    tenant: row.tenant as string,
    action: row.action as string,
    input: row.input === null ? undefined : row.input,
    connectionId: row.connection_id as string,
    caller: row.caller as Approval['caller'],
    risk: row.risk as Approval['risk'],
    ...optional<'reason', string>('reason', row.reason),
    state: row.state as ApprovalState,
    createdAt: iso(row.created_at)!,
    ...optional<'decidedAt', string>('decidedAt', iso(row.decided_at)),
    ...optional<'decidedBy', string>('decidedBy', row.decided_by),
    ...optional<'result', unknown>('result', row.result),
    ...optional<'error', string>('error', row.error),
  }
}

/** Builds the object that `data @> object` needs for a dot path: `a.b` and 1 give `{a:{b:1}}`. */
function nest(path: readonly string[], value: Json): Json {
  let result: Json = value
  for (let index = path.length - 1; index >= 0; index--) result = { [path[index]!]: result }
  return result
}

const RECORD_COLUMNS = `tenant, connection_id, connector, type, id, data, shared, url, title, text,
  scope, updated_at, synced_at, deleted`
const SORT_KEY = `to_char(sort_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as sort_key`
const CONNECTION_COLUMNS = `id, tenant, connector, kind, user_id, account, account_label, status,
  scopes, meta, created_at, updated_at`
const SYNC_COLUMNS = `connection_id, resource, cursor, phase, last_run_at, next_run_at, error, records`
const APPROVAL_COLUMNS = `id, tenant, action, input, connection_id, caller, risk, reason, state,
  created_at, decided_at, decided_by, result, error`
const REF_SET = `jsonb_to_recordset($REFS::jsonb) as x(connector text, type text, id text)`

interface CursorData {
  /** The order. */
  o: string
  /** A hash of the query, so a cursor of another query does not pass. */
  h: string
  /** The keys of the last row. */
  k: (string | number)[]
}

const encodeCursor = (data: CursorData): string =>
  Buffer.from(JSON.stringify(data), 'utf8').toString('base64url')

function decodeCursor(cursor: string, order: string, hash: string, keys: number): CursorData {
  const bad = () => new StoreError('INVALID', 'The cursor does not belong to this query.')
  let data: CursorData
  try {
    data = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as CursorData
  } catch {
    throw bad()
  }
  if (!isPlainObject(data) || data.o !== order || data.h !== hash) throw bad()
  if (!Array.isArray(data.k) || data.k.length !== keys) throw bad()
  if (!data.k.every(key => isString(key) || isNumber(key))) throw bad()
  return data
}

export function postgresStore(options: PostgresStoreOptions): PostgresStore {
  const { db } = options
  const keys = encryptionKeys(options.encryptionKey)
  const schema = sqlName(options.schema ?? 'biscuit', 'The schema')
  const language = sqlName(options.language ?? 'english', 'The language')
  const s = `"${schema}"`
  const rls = options.rowLevelSecurity === true
  const embed = options.embed
  const onEmbedError = options.onEmbedError ?? (() => {})
  const weight = Math.min(1, Math.max(0, options.semantic?.weight ?? 0.5))
  const candidates = Math.min(1000, Math.max(1, Math.trunc(options.semantic?.candidates ?? 100)))
  const minSimilarity = options.semantic?.minSimilarity ?? 0
  const deliveryTtlMs = options.deliveryTtlMs ?? 7 * DAY_MS
  const dimensions = options.embeddingDimensions
  if (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions < 1))
    throw new StoreError('INVALID', '`embeddingDimensions` must be a positive whole number.')
  let claims = 0

  const setTenant = (tx: Db, tenant: string, system: boolean) =>
    tx.query(
      `select set_config('biscuit.tenant', $1, true), set_config('biscuit.system', $2, true)`,
      [tenant, system ? 'on' : 'off'],
    )

  /** Runs statements of one tenant. With row level security: in a transaction that sets the tenant. */
  const scoped = <T>(tenant: string, work: (tx: Db) => Promise<T>, atomic = false): Promise<T> => {
    if (!rls && !atomic) return work(db)
    return db.transaction(async tx => {
      if (rls) await setTenant(tx, tenant, false)
      return work(tx)
    })
  }

  /** A read that crosses tenants on purpose. */
  const system = <T>(work: (tx: Db) => Promise<T>): Promise<T> => {
    if (!rls) return work(db)
    return db.transaction(async tx => {
      await setTenant(tx, '', true)
      return work(tx)
    })
  }

  /**
   * For a method that has a connection id and no tenant: reads the tenant of the connection,
   * then runs `work` in that tenant. Returns `undefined` when no such connection exists.
   */
  const withConnection = async <T>(
    connectionId: string,
    work: (tx: Db, tenant: string) => Promise<T>,
    atomic = false,
  ): Promise<T | undefined> => {
    const lookup = async (tx: Db) =>
      (
        await tx.query<{ tenant: string }>(`select tenant from ${s}.connections where id = $1`, [
          connectionId,
        ])
      ).rows[0]?.tenant
    if (!rls && !atomic) {
      const tenant = await lookup(db)
      return tenant === undefined ? undefined : work(db, tenant)
    }
    return db.transaction(async tx => {
      if (rls) await setTenant(tx, '', true)
      const tenant = await lookup(tx)
      if (tenant === undefined) return undefined
      if (rls) await setTenant(tx, tenant, false)
      return work(tx, tenant)
    })
  }

  const aad = (tenant: string, connectionId: string) => JSON.stringify([tenant, connectionId])

  const writeCredentials = (
    tx: Db,
    tenant: string,
    connectionId: string,
    credentials: Credentials,
  ) =>
    tx.query(
      `insert into ${s}.credentials (connection_id, tenant, sealed, key_id, updated_at)
       values ($1, $2, $3, $4, now())
       on conflict (connection_id) do update
         set sealed = excluded.sealed, key_id = excluded.key_id, updated_at = now()
         where ${s}.credentials.tenant = excluded.tenant`,
      [
        connectionId,
        tenant,
        sealCredentials(credentials, keys, aad(tenant, connectionId)),
        keys.currentKeyId,
      ],
    )

  // ── semantic search ──

  /** The schema of the vector extension when the store keeps embeddings, else `undefined`. */
  let vector: Promise<string | undefined> | undefined
  const vectorOf = (): Promise<string | undefined> => {
    if (!embed) return Promise.resolve(undefined)
    vector ??= (async () => {
      const found = await vectorSchema(db, false)
      if (found === undefined) return undefined
      const table = await db.query<{ t: string | null }>(`select to_regclass($1)::text as t`, [
        `${s}.embeddings`,
      ])
      return table.rows[0]?.t ? found : undefined
    })().catch(() => {
      vector = undefined
      return undefined
    })
    return vector
  }

  const vectorText = (values: readonly number[]): string => {
    if (!Array.isArray(values) || values.length === 0 || !values.every(Number.isFinite))
      throw new StoreError(
        'INVALID',
        '`embed` must return one array of finite numbers for each text.',
      )
    return `[${values.join(',')}]`
  }

  const CONTENT = `left(coalesce(r.title, '') || E'\\n' || coalesce(r.text, ''), ${EMBED_CHARS})`

  /** Embeds rows `{connection_id, connector, type, id, content, hash}` and stores the vectors. */
  const embedRows = async (tenant: string, vs: string, rows: readonly Row[]): Promise<number> => {
    let count = 0
    for (let start = 0; start < rows.length; start += EMBED_BATCH) {
      const batch = rows.slice(start, start + EMBED_BATCH)
      const vectors = await embed!(batch.map(row => row.content as string))
      if (vectors.length !== batch.length)
        throw new StoreError('INVALID', '`embed` must return one vector for each text.')
      const items = batch.map((row, index) => ({
        connection_id: row.connection_id,
        connector: row.connector,
        type: row.type,
        id: row.id,
        hash: row.hash,
        embedding: vectorText(vectors[index]!),
      }))
      // The join drops a record that went away while `embed` ran.
      await scoped(tenant, tx =>
        tx.query(
          `insert into ${s}.embeddings (tenant, connection_id, connector, type, id, hash, embedding)
           select r.tenant, r.connection_id, r.connector, r.type, r.id, x.hash,
                  x.embedding::"${vs}".vector
           from jsonb_to_recordset($2::jsonb)
             as x(connection_id text, connector text, type text, id text, hash text, embedding text)
           join ${s}.records r on r.tenant = $1 and r.connection_id = x.connection_id
             and r.connector = x.connector and r.type = x.type and r.id = x.id
           on conflict (tenant, connection_id, connector, type, id) do update
             set hash = excluded.hash, embedding = excluded.embedding`,
          [tenant, json(items)],
        ),
      )
      count += batch.length
    }
    return count
  }

  const embedRefs = async (
    tenant: string,
    connectionId: string,
    refs: readonly RecordRef[],
  ): Promise<void> => {
    const vs = await vectorOf()
    if (vs === undefined || refs.length === 0) return
    try {
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select r.connection_id, r.connector, r.type, r.id, ${CONTENT} as content,
                  md5(${CONTENT}) as hash
           from ${s}.records r
           join ${REF_SET.replace('$REFS', '$3')}
             on x.connector = r.connector and x.type = r.type and x.id = r.id
           where r.tenant = $1 and r.connection_id = $2 and not r.deleted
             and btrim(${CONTENT}, E' \\n\\t') <> ''`,
          [tenant, connectionId, json(refs)],
        ),
      )
      await embedRows(tenant, vs, rows)
    } catch (error) {
      onEmbedError(error)
    }
  }

  // ── the mirror ──

  const upsertSql = `
insert into ${s}.records (tenant, connection_id, connector, type, id, data, shared, shared_type,
  url, title, text, scope, updated_at, deleted, synced_at)
select $1::text, $2::text, x.connector, x.type, x.id, coalesce(x.data, 'null'::jsonb), x.shared,
  x.shared ->> 'type', x.url, x.title, x.text, x.scope, x.updated_at, coalesce(x.deleted, false),
  now()
from jsonb_to_recordset($3::jsonb) as x(connector text, type text, id text, data jsonb,
  shared jsonb, url text, title text, text text, scope text, updated_at timestamptz,
  deleted boolean)
on conflict (tenant, connection_id, connector, type, id) do update set
  data = excluded.data, shared = excluded.shared, shared_type = excluded.shared_type,
  url = excluded.url, title = excluded.title, text = excluded.text, scope = excluded.scope,
  updated_at = excluded.updated_at, deleted = excluded.deleted, synced_at = now()
where (records.data, records.shared, records.url, records.title, records.text, records.scope,
       records.updated_at, records.deleted)
  is distinct from (excluded.data, excluded.shared, excluded.url, excluded.title, excluded.text,
       excluded.scope, excluded.updated_at, excluded.deleted)
returning connector, type, id, deleted`

  const tombstoneSql = `
update ${s}.records r set deleted = true, synced_at = now()
from ${REF_SET.replace('$REFS', '$3')}
where r.tenant = $1 and r.connection_id = $2 and r.connector = x.connector and r.type = x.type
  and r.id = x.id and not r.deleted
returning r.connector, r.type, r.id`

  /** Removes the links of refs that no connection of the tenant holds as a live record. */
  const unlinkSql = `
with gone as (
  select x.connector, x.type, x.id from ${REF_SET.replace('$REFS', '$2')}
  where not exists (
    select 1 from ${s}.records r
    where r.tenant = $1 and r.connector = x.connector and r.type = x.type and r.id = x.id
      and not r.deleted)
)
delete from ${s}.links l using gone g
where l.tenant = $1 and (
  (l.from_connector = g.connector and l.from_type = g.type and l.from_id = g.id) or
  (l.to_connector = g.connector and l.to_type = g.type and l.to_id = g.id))`

  const chunks = <T>(items: readonly T[]): T[][] => {
    const result: T[][] = []
    for (let start = 0; start < items.length; start += BATCH)
      result.push(items.slice(start, start + BATCH))
    return result
  }

  const store: PostgresStore = {
    async migrate() {
      const vs = embed ? await vectorSchema(db, true) : undefined
      await runMigrations(db, {
        schema,
        language,
        rowLevelSecurity: rls,
        ...(vs === undefined ? {} : { vector: vs }),
        ...(dimensions === undefined ? {} : { embeddingDimensions: dimensions }),
      })
      vector = undefined
    },

    async close() {
      await db.close?.()
    },

    async semanticSearch() {
      return (await vectorOf()) !== undefined
    },

    // ── connections ──

    async createConnection(connection, credentials) {
      const tenant = need(connection.tenant)
      try {
        return await scoped(
          tenant,
          async tx => {
            const { rows } = await tx.query(
              `insert into ${s}.connections (id, tenant, connector, kind, user_id, account,
                 account_label, status, scopes, meta)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10::jsonb)
               returning ${CONNECTION_COLUMNS}`,
              [
                connection.id,
                tenant,
                connection.connector,
                connection.kind,
                connection.userId ?? null,
                connection.account,
                connection.accountLabel ?? null,
                connection.status,
                [...connection.scopes],
                json(connection.meta ?? {}),
              ],
            )
            await writeCredentials(tx, tenant, connection.id, credentials)
            return toConnection(rows[0]!)
          },
          true,
        )
      } catch (error) {
        if (pgCode(error) === '23505')
          throw new StoreError('CONFLICT', `The connection ${connection.id} exists already.`)
        throw error
      }
    },

    async getConnection(tenant, id) {
      need(tenant)
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select ${CONNECTION_COLUMNS} from ${s}.connections where tenant = $1 and id = $2`,
          [tenant, id],
        ),
      )
      return rows[0] ? toConnection(rows[0]) : undefined
    },

    async listConnections(tenant, filter = {}) {
      need(tenant)
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select ${CONNECTION_COLUMNS} from ${s}.connections
           where tenant = $1 and ($2::text is null or connector = $2)
             and ($3::text is null or user_id = $3)
           order by created_at, id`,
          [tenant, filter.connector ?? null, filter.userId ?? null],
        ),
      )
      return rows.map(toConnection)
    },

    async findConnections(connector, account) {
      // Crosses tenants on purpose: a webhook names an account, not a tenant.
      const { rows } = await system(tx =>
        tx.query(
          `select ${CONNECTION_COLUMNS} from ${s}.connections
           where connector = $1 and account = $2 order by tenant, created_at, id`,
          [connector, account],
        ),
      )
      return rows.map(toConnection)
    },

    async updateConnection(tenant, id, patch) {
      need(tenant)
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `update ${s}.connections set
             status = coalesce($3, status),
             scopes = coalesce($4::text[], scopes),
             meta = coalesce($5::jsonb, meta),
             account_label = coalesce($6, account_label),
             updated_at = now()
           where tenant = $1 and id = $2
           returning ${CONNECTION_COLUMNS}`,
          [
            tenant,
            id,
            patch.status ?? null,
            patch.scopes ? [...patch.scopes] : null,
            patch.meta ? json(patch.meta) : null,
            patch.accountLabel ?? null,
          ],
        ),
      )
      if (!rows[0]) throw new StoreError('NOT_FOUND', `No connection ${id} in this tenant.`)
      return toConnection(rows[0])
    },

    async removeConnection(tenant, id) {
      need(tenant)
      await scoped(
        tenant,
        async tx => {
          // The links of records that only this connection holds go with it.
          await tx.query(
            `delete from ${s}.links l
             where l.tenant = $1 and exists (
               select 1 from ${s}.records r
               where r.tenant = $1 and r.connection_id = $2 and (
                 (r.connector = l.from_connector and r.type = l.from_type and r.id = l.from_id) or
                 (r.connector = l.to_connector and r.type = l.to_type and r.id = l.to_id))
               and not exists (
                 select 1 from ${s}.records o
                 where o.tenant = $1 and o.connection_id <> $2 and o.connector = r.connector
                   and o.type = r.type and o.id = r.id and not o.deleted))`,
            [tenant, id],
          )
          // Credentials, records, embeddings and sync state go by `on delete cascade`.
          await tx.query(`delete from ${s}.connections where tenant = $1 and id = $2`, [tenant, id])
        },
        true,
      )
    },

    async getCredentials(connectionId) {
      return withConnection(connectionId, async (tx, tenant) => {
        const { rows } = await tx.query<{ sealed: Uint8Array }>(
          `select sealed from ${s}.credentials where tenant = $1 and connection_id = $2`,
          [tenant, connectionId],
        )
        return rows[0]
          ? openCredentials(rows[0].sealed, keys, aad(tenant, connectionId))
          : undefined
      })
    },

    async setCredentials(connectionId, credentials) {
      const done = await withConnection(connectionId, async (tx, tenant) => {
        await writeCredentials(tx, tenant, connectionId, credentials)
        return true
      })
      if (!done) throw new StoreError('NOT_FOUND', `No connection ${connectionId}.`)
    },

    async reencryptCredentials() {
      const { rows } = await system(tx =>
        tx.query<{ connection_id: string; tenant: string }>(
          `select connection_id, tenant from ${s}.credentials where key_id <> $1`,
          [keys.currentKeyId],
        ),
      )
      let count = 0
      for (const row of rows) {
        const changed = await scoped(
          row.tenant,
          async tx => {
            const found = await tx.query<{ sealed: Uint8Array }>(
              `select sealed from ${s}.credentials
               where tenant = $1 and connection_id = $2 and key_id <> $3 for update`,
              [row.tenant, row.connection_id, keys.currentKeyId],
            )
            if (!found.rows[0]) return false
            const credentials = openCredentials(
              found.rows[0].sealed,
              keys,
              aad(row.tenant, row.connection_id),
            )
            await writeCredentials(tx, row.tenant, row.connection_id, credentials)
            return true
          },
          true,
        )
        if (changed) count++
      }
      return count
    },

    // ── mirror ──

    async applyChanges(connection, changes) {
      const tenant = need(connection.tenant)
      // The last change of a record wins. One statement cannot write a row twice.
      const last = new Map<string, Exclude<Change, { op: 'refetch' }>>()
      for (const change of changes) {
        if (change.op === 'refetch') continue
        const key = refKey(change.op === 'upsert' ? change.record : change.ref)
        last.delete(key)
        last.set(key, change)
      }
      const upserts: object[] = []
      const deletes: RecordRef[] = []
      for (const change of last.values()) {
        if (change.op === 'delete') {
          deletes.push({
            connector: change.ref.connector,
            type: change.ref.type,
            id: change.ref.id,
          })
          continue
        }
        const record = change.record
        upserts.push({
          connector: record.connector,
          type: record.type,
          id: record.id,
          data: record.data ?? null,
          shared: record.shared ?? null,
          url: record.url ?? null,
          title: record.title ?? null,
          text: record.text ?? null,
          scope: record.scope ?? null,
          updated_at: time(record.updatedAt),
          deleted: record.deleted === true,
        })
      }
      if (upserts.length === 0 && deletes.length === 0) return []

      const vs = await vectorOf()
      const changed = new Map<string, RecordRef>()
      const live: RecordRef[] = []
      try {
        await scoped(
          tenant,
          async tx => {
            const gone: RecordRef[] = []
            for (const batch of chunks(upserts)) {
              const { rows } = await tx.query(upsertSql, [tenant, connection.id, json(batch)])
              for (const row of rows) {
                const ref = refOf(row)
                changed.set(refKey(ref), ref)
                if (row.deleted === true) gone.push(ref)
                else live.push(ref)
              }
            }
            for (const batch of chunks(deletes)) {
              const { rows } = await tx.query(tombstoneSql, [tenant, connection.id, json(batch)])
              for (const row of rows) {
                const ref = refOf(row)
                changed.set(refKey(ref), ref)
                gone.push(ref)
              }
            }
            for (const batch of chunks(gone)) {
              await tx.query(unlinkSql, [tenant, json(batch)])
              if (vs !== undefined)
                await tx.query(
                  `delete from ${s}.embeddings e using ${REF_SET.replace('$REFS', '$3')}
                   where e.tenant = $1 and e.connection_id = $2 and e.connector = x.connector
                     and e.type = x.type and e.id = x.id`,
                  [tenant, connection.id, json(batch)],
                )
            }
          },
          true,
        )
      } catch (error) {
        if (pgCode(error) === '23503')
          throw new StoreError('NOT_FOUND', `No connection ${connection.id} in this tenant.`)
        throw error
      }
      // After the commit: a slow or failed `embed` must not hold or undo the write.
      await embedRefs(tenant, connection.id, live)
      return [...changed.values()]
    },

    async getRecord(tenant, ref) {
      need(tenant)
      // A deleted record stays as a tombstone row, and reads as "not there".
      // Two connections of a tenant can hold the same record: the newest copy wins.
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select ${RECORD_COLUMNS} from ${s}.records
           where tenant = $1 and connector = $2 and type = $3 and id = $4 and not deleted
           order by synced_at desc, connection_id limit 1`,
          [tenant, ref.connector, ref.type, ref.id],
        ),
      )
      return rows[0] ? toRecord(rows[0], false) : undefined
    },

    async query(tenant, query, visibility) {
      need(tenant)
      const params: unknown[] = []
      const p = (value: unknown): string => `$${params.push(value)}`
      const conditions = [`r.tenant = ${p(tenant)}`, 'not r.deleted']

      if (query.connectors)
        conditions.push(`r.connector = any(${p([...query.connectors])}::text[])`)
      if (query.type !== undefined)
        conditions.push(`${query.shared ? 'r.shared_type' : 'r.type'} = ${p(query.type)}`)
      const column = query.shared ? 'r.shared' : 'r.data'
      for (const [path, value] of Object.entries(query.where ?? {})) {
        const parts = path.split('.')
        if (path === '' || parts.some(part => part === ''))
          throw new StoreError('INVALID', 'A `where` path must be a dot path with no empty part.')
        const scalar = value === null || !(Array.isArray(value) || isPlainObject(value))
        // A scalar under object keys: containment, which the GIN index serves. An array, an
        // object or an array index in the path: plain equality at the path.
        if (scalar && !parts.some(part => /^\d+$/.test(part)))
          conditions.push(`${column} @> ${p(json(nest(parts, value)))}::jsonb`)
        else conditions.push(`${column} #> ${p(parts)}::text[] = ${p(json(value))}::jsonb`)
      }
      if (query.ids) conditions.push(`r.id = any(${p([...query.ids])}::text[])`)
      if (query.linkedTo) {
        const c = p(query.linkedTo.connector)
        const t = p(query.linkedTo.type)
        const i = p(query.linkedTo.id)
        conditions.push(`(
          exists (select 1 from ${s}.links l where l.tenant = r.tenant
            and l.from_connector = ${c} and l.from_type = ${t} and l.from_id = ${i}
            and l.to_connector = r.connector and l.to_type = r.type and l.to_id = r.id)
          or exists (select 1 from ${s}.links l where l.tenant = r.tenant
            and l.to_connector = ${c} and l.to_type = ${t} and l.to_id = ${i}
            and l.from_connector = r.connector and l.from_type = r.type and l.from_id = r.id))`)
      }
      if (query.updatedSince !== undefined)
        conditions.push(
          `r.sort_at >= ${p(requireTime(query.updatedSince, '`updatedSince`'))}::timestamptz`,
        )

      // What the caller can see. A connector that `scopes` does not name is not visible.
      if (visibility.connections)
        conditions.push(`r.connection_id = any(${p([...visibility.connections])}::text[])`)
      if (visibility.scopes) {
        const all: string[] = []
        const some: Record<string, string[]> = {}
        for (const [connector, scopes] of Object.entries(visibility.scopes)) {
          if (scopes === 'all') all.push(connector)
          else some[connector] = [...scopes]
        }
        conditions.push(
          `(r.connector = any(${p(all)}::text[]) or (${p(json(some))}::jsonb -> r.connector) ? r.scope)`,
        )
      }

      const search = query.search?.trim() ? query.search.trim() : undefined
      const order =
        search !== undefined
          ? (query.order ?? 'relevance')
          : query.order === undefined || query.order === 'relevance'
            ? 'updated-desc'
            : query.order
      const limit = Math.min(
        MAX_LIMIT,
        Math.max(1, Math.trunc(isNumber(query.limit) ? query.limit : DEFAULT_LIMIT)),
      )
      const hash = createHash('sha256')
        .update(
          JSON.stringify([
            tenant,
            query.connectors ?? null,
            query.type ?? null,
            query.shared === true,
            query.where ?? null,
            search ?? null,
            query.ids ?? null,
            query.linkedTo ? refKey(query.linkedTo) : null,
            query.updatedSince ?? null,
          ]),
        )
        .digest('base64url')
        .slice(0, 12)

      let from: string
      let withClause = ''
      if (search === undefined) {
        from = `select r.* from ${s}.records r where ${conditions.join(' and ')}`
      } else {
        const tsq = `websearch_to_tsquery('${language}', ${p(text(search))})`
        let queryVector: string | undefined
        const vs = await vectorOf()
        if (vs !== undefined) {
          try {
            queryVector = vectorText((await embed!([search]))[0]!)
          } catch (error) {
            // Full-text search still answers.
            onEmbedError(error)
          }
        }
        if (vs === undefined || queryVector === undefined) {
          from = `select r.*, ts_rank(r.search, ${tsq}, 32)::float8 as score
                  from ${s}.records r where ${conditions.join(' and ')} and r.search @@ ${tsq}`
        } else {
          const distance = `e.embedding operator("${vs}".<=>) ${p(queryVector)}::"${vs}".vector`
          withClause = `with sem as (
            -- A zero vector has no direction: its similarity is NaN, which counts as 0.
            select e.connection_id, e.connector, e.type, e.id,
              coalesce(nullif(1 - (${distance}), 'NaN'::float8), 0) as sim
            from ${s}.embeddings e
            join ${s}.records r on r.tenant = e.tenant and r.connection_id = e.connection_id
              and r.connector = e.connector and r.type = e.type and r.id = e.id
            where e.tenant = ${p(tenant)} and ${conditions.join(' and ')}
            order by ${distance} limit ${candidates})`
          const min = p(minSimilarity)
          from = `select r.*, (${p(1 - weight)}::float8 * ts_rank(r.search, ${tsq}, 32)
                    + ${p(weight)}::float8 * greatest(coalesce(sem.sim, 0), 0))::float8 as score
                  from ${s}.records r
                  left join sem on sem.connection_id = r.connection_id
                    and sem.connector = r.connector and sem.type = r.type and sem.id = r.id
                    and sem.sim > ${min}::float8
                  where ${conditions.join(' and ')} and (r.search @@ ${tsq} or sem.id is not null)`
        }
      }

      // A keyset cursor: the sort keys of the last row. Each key sorts the same way, so one row
      // comparison finds the next page, and a row that arrives between pages moves none.
      const relevance = order === 'relevance'
      const keyColumns = relevance
        ? ['score', 'sort_at', 'connection_id', 'connector', 'type', 'id']
        : ['sort_at', 'connection_id', 'connector', 'type', 'id']
      const direction = order === 'updated-asc' ? 'asc' : 'desc'
      let after = ''
      if (query.cursor !== undefined) {
        const { k } = decodeCursor(query.cursor, order, hash, keyColumns.length)
        const values = k.map((key, index) => {
          const name = keyColumns[index]
          if (name === 'score') return `${p(Number(key))}::float8`
          if (name !== 'sort_at') return p(String(key))
          // The text of the time, with its microseconds: a `Date` would lose them.
          if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(String(key)))
            throw new StoreError('INVALID', 'The cursor does not belong to this query.')
          return `${p(key)}::timestamptz`
        })
        after = `where (${keyColumns.join(', ')}) ${direction === 'asc' ? '>' : '<'} (${values.join(', ')})`
      }
      const sql = `${withClause}
        select ${RECORD_COLUMNS}, ${SORT_KEY}${search === undefined ? '' : ', score'}
        from (${from}) q ${after}
        order by ${keyColumns.map(name => `${name} ${direction}`).join(', ')}
        limit ${limit + 1}`
      const { rows } = await scoped(tenant, tx => tx.query(sql, params))
      const page = rows.slice(0, limit)
      const records = page.map(row => toRecord(row, search !== undefined))
      if (rows.length <= limit) return { records }
      const lastRow = page[page.length - 1]!
      const k: (string | number)[] = [
        lastRow.sort_key as string,
        lastRow.connection_id as string,
        lastRow.connector as string,
        lastRow.type as string,
        lastRow.id as string,
      ]
      if (relevance) k.unshift(Number(lastRow.score))
      return { records, cursor: encodeCursor({ o: order, h: hash, k }) } satisfies QueryPage
    },

    async putLinks(tenant, links) {
      need(tenant)
      if (links.length === 0) return
      const items = links.map(link => ({
        fc: link.from.connector,
        ft: link.from.type,
        fi: link.from.id,
        tc: link.to.connector,
        tt: link.to.type,
        ti: link.to.id,
        relation: link.relation,
        source: link.source,
      }))
      await scoped(
        tenant,
        async tx => {
          for (const batch of chunks(items))
            await tx.query(
              `insert into ${s}.links (tenant, from_connector, from_type, from_id, to_connector,
                 to_type, to_id, relation, source)
               select $1::text, x.fc, x.ft, x.fi, x.tc, x.tt, x.ti, x.relation, x.source
               from jsonb_to_recordset($2::jsonb) as x(fc text, ft text, fi text, tc text, tt text,
                 ti text, relation text, source text)
               on conflict do nothing`,
              [tenant, json(batch)],
            )
        },
        items.length > BATCH,
      )
    },

    async clearLinks(tenant, from, source) {
      need(tenant)
      await scoped(tenant, tx =>
        tx.query(
          `delete from ${s}.links
           where tenant = $1 and from_connector = $2 and from_type = $3 and from_id = $4
             and ($5::text is null or source = $5)`,
          [tenant, from.connector, from.type, from.id, source ?? null],
        ),
      )
    },

    async links(tenant, ref) {
      need(tenant)
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select from_connector, from_type, from_id, to_connector, to_type, to_id, relation, source
           from ${s}.links
           where tenant = $1 and (
             (from_connector = $2 and from_type = $3 and from_id = $4) or
             (to_connector = $2 and to_type = $3 and to_id = $4))
           order by from_connector, from_type, from_id, to_connector, to_type, to_id, relation, source`,
          [tenant, ref.connector, ref.type, ref.id],
        ),
      )
      return rows.map(toLink)
    },

    // ── sync ──

    async getSyncState(connectionId, resource) {
      return withConnection(connectionId, async (tx, tenant) => {
        const { rows } = await tx.query(
          `select ${SYNC_COLUMNS} from ${s}.sync_state
           where tenant = $1 and connection_id = $2 and resource = $3`,
          [tenant, connectionId, resource],
        )
        return rows[0] ? toSyncState(rows[0]) : undefined
      })
    },

    async setSyncState(state) {
      const done = await withConnection(state.connectionId, async (tx, tenant) => {
        await tx.query(
          `insert into ${s}.sync_state (tenant, connection_id, resource, cursor, phase,
             last_run_at, next_run_at, error, records)
           values ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8, $9)
           on conflict (connection_id, resource) do update set
             cursor = excluded.cursor, phase = excluded.phase, last_run_at = excluded.last_run_at,
             next_run_at = excluded.next_run_at, error = excluded.error, records = excluded.records
           where ${s}.sync_state.tenant = excluded.tenant`,
          [
            tenant,
            state.connectionId,
            state.resource,
            text(state.cursor),
            state.phase,
            time(state.lastRunAt),
            time(state.nextRunAt),
            text(state.error),
            Math.trunc(state.records),
          ],
        )
        return true
      })
      if (!done) throw new StoreError('NOT_FOUND', `No connection ${state.connectionId}.`)
    },

    async listSyncStates(connectionId) {
      const states = await withConnection(connectionId, async (tx, tenant) => {
        const { rows } = await tx.query(
          `select ${SYNC_COLUMNS} from ${s}.sync_state
           where tenant = $1 and connection_id = $2 order by resource`,
          [tenant, connectionId],
        )
        return rows.map(toSyncState)
      })
      return states ?? []
    },

    async claimDelivery(connector, deliveryId) {
      if (!connector || !deliveryId)
        throw new StoreError('INVALID', 'A delivery needs a connector and an id.')
      if (++claims % PURGE_EVERY === 0) await store.purgeDeliveries().catch(() => 0)
      // One atomic statement: of two claims at one time, one inserts the row.
      const { rows } = await db.query(
        `insert into ${s}.deliveries (connector, delivery_id) values ($1, $2)
         on conflict (connector, delivery_id) do nothing returning 1 as claimed`,
        [connector, deliveryId],
      )
      return rows.length === 1
    },

    async releaseDelivery(connector, deliveryId) {
      await db.query(`delete from ${s}.deliveries where connector = $1 and delivery_id = $2`, [
        connector,
        deliveryId,
      ])
    },

    async lease(key, ttlMs) {
      if (!isString(key) || key === '') throw new StoreError('INVALID', 'A lease needs a key.')
      const ttl = leaseTtl(ttlMs)
      const token = randomUUID()
      // One atomic statement: the insert wins a free key, the update takes an expired row.
      // `clock_timestamp()` is the clock of the database, also inside a long transaction.
      const { rows } = await db.query(
        `insert into ${s}.leases (key, token, expires_at)
         values ($1, $2, clock_timestamp() + ($3::float8 * interval '1 millisecond'))
         on conflict (key) do update
           set token = excluded.token, expires_at = excluded.expires_at
           where ${s}.leases.expires_at <= clock_timestamp()
         returning 1 as held`,
        [key, token, ttl],
      )
      if (rows.length !== 1) return undefined
      return {
        token,
        async renew(next) {
          const renewed = await db.query(
            `update ${s}.leases
             set expires_at = clock_timestamp() + ($3::float8 * interval '1 millisecond')
             where key = $1 and token = $2 and expires_at > clock_timestamp()
             returning 1 as held`,
            [key, token, leaseTtl(next ?? ttl)],
          )
          return renewed.rows.length === 1
        },
        async release() {
          await db.query(`delete from ${s}.leases where key = $1 and token = $2`, [key, token])
        },
      }
    },

    async listSyncableConnections(page = {}) {
      const limit = Math.min(Math.max(1, Math.trunc(page.limit ?? 100)), MAX_LIMIT)
      let after: string | undefined
      if (page.cursor !== undefined) {
        try {
          const data: unknown = JSON.parse(Buffer.from(page.cursor, 'base64url').toString())
          if (isArray(data) && isString(data[0])) after = data[0]
        } catch {
          // Falls to the error below.
        }
        if (after === undefined) throw new StoreError('INVALID', 'The cursor is not valid.')
      }
      // Crosses tenants on purpose: the worker serves each tenant.
      const { rows } = await system(tx =>
        tx.query(
          `select ${CONNECTION_COLUMNS} from ${s}.connections
           where status <> 'removed' and ($1::text is null or id > $1::text collate "C")
           order by id limit $2`,
          [after ?? null, limit + 1],
        ),
      )
      const connections = rows.slice(0, limit).map(toConnection)
      const last = connections.at(-1)
      return {
        connections,
        ...(rows.length > limit && last
          ? { cursor: Buffer.from(JSON.stringify([last.id])).toString('base64url') }
          : {}),
      }
    },

    async purgeDeliveries(olderThanMs = deliveryTtlMs) {
      // A lease that expired a day ago belongs to a job that is gone.
      await db
        .query(`delete from ${s}.leases where expires_at < clock_timestamp() - interval '1 day'`)
        .catch(() => undefined)
      const { rows } = await db.query(
        `delete from ${s}.deliveries
         where seen_at < now() - ($1::float8 * interval '1 millisecond') returning 1 as gone`,
        [olderThanMs],
      )
      return rows.length
    },

    // ── approvals ──

    async createApproval(approval) {
      const tenant = need(approval.tenant)
      try {
        const { rows } = await scoped(tenant, tx =>
          tx.query(
            `insert into ${s}.approvals (tenant, id, action, input, connection_id, caller, risk,
               reason, state, created_at, decided_at, decided_by, result, error)
             values ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8, $9,
               coalesce($10::timestamptz, now()), $11::timestamptz, $12, $13::jsonb, $14)
             returning ${APPROVAL_COLUMNS}`,
            [
              tenant,
              approval.id,
              approval.action,
              json(approval.input),
              approval.connectionId,
              json(approval.caller),
              approval.risk,
              text(approval.reason),
              approval.state,
              time(approval.createdAt),
              time(approval.decidedAt),
              approval.decidedBy ?? null,
              json(approval.result),
              text(approval.error),
            ],
          ),
        )
        return toApproval(rows[0]!)
      } catch (error) {
        if (pgCode(error) === '23505')
          throw new StoreError('CONFLICT', `The approval ${approval.id} exists already.`)
        throw error
      }
    },

    async getApproval(tenant, id) {
      need(tenant)
      const { rows } = await scoped(tenant, tx =>
        tx.query(`select ${APPROVAL_COLUMNS} from ${s}.approvals where tenant = $1 and id = $2`, [
          tenant,
          id,
        ]),
      )
      return rows[0] ? toApproval(rows[0]) : undefined
    },

    async listApprovals(tenant, filter = {}) {
      need(tenant)
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select ${APPROVAL_COLUMNS} from ${s}.approvals
           where tenant = $1 and ($2::text is null or state = $2)
           order by created_at desc, id`,
          [tenant, filter.state ?? null],
        ),
      )
      return rows.map(toApproval)
    },

    async updateApproval(tenant, id, patch) {
      need(tenant)
      const params: unknown[] = [tenant, id]
      const p = (value: unknown): string => `$${params.push(value)}`
      const sets: string[] = []
      if (patch.reason !== undefined) sets.push(`reason = ${p(text(patch.reason))}`)
      if (patch.decidedBy !== undefined) sets.push(`decided_by = ${p(patch.decidedBy)}`)
      if (patch.result !== undefined) sets.push(`result = ${p(json(patch.result))}::jsonb`)
      if (patch.error !== undefined) sets.push(`error = ${p(text(patch.error))}`)
      let guard = ''
      if (patch.state !== undefined) {
        if (!Object.hasOwn(TRANSITIONS, patch.state))
          throw new StoreError('INVALID', 'The patch has an unknown approval state.')
        const from = TRANSITIONS[patch.state]
        sets.push(`state = ${p(patch.state)}`)
        // Compare and set: the row changes only from a state that allows it. Of two approves
        // at one time, the second finds no row, because the first holds the row lock.
        guard = ` and state = any(${p([...from])}::text[])`
        const decided = patch.state !== 'failed' || patch.decidedAt !== undefined
        if (decided)
          sets.push(
            `decided_at = coalesce(${p(time(patch.decidedAt))}::timestamptz, decided_at, now())`,
          )
      } else if (patch.decidedAt !== undefined) {
        sets.push(`decided_at = ${p(requireTime(patch.decidedAt, '`decidedAt`'))}::timestamptz`)
      }
      return scoped(tenant, async tx => {
        if (sets.length > 0) {
          const { rows } = await tx.query(
            `update ${s}.approvals set ${sets.join(', ')}
             where tenant = $1 and id = $2${guard} returning ${APPROVAL_COLUMNS}`,
            params,
          )
          if (rows[0]) return toApproval(rows[0])
        }
        const { rows } = await tx.query(
          `select ${APPROVAL_COLUMNS} from ${s}.approvals where tenant = $1 and id = $2`,
          [tenant, id],
        )
        if (!rows[0]) throw new StoreError('NOT_FOUND', `No approval ${id} in this tenant.`)
        if (sets.length === 0) return toApproval(rows[0])
        // Two readers can both see that a pending approval is too old. The second one changes
        // nothing and gets the expired approval. Each other repeat is an error.
        if (patch.state === 'expired' && rows[0].state === 'expired') return toApproval(rows[0])
        throw new StoreError(
          'APPROVAL_STATE',
          `The approval ${id} is ${String(rows[0].state)}: it cannot change to ${String(patch.state)}.`,
        )
      })
    },

    async embedPending(tenant, limit = 200) {
      need(tenant)
      const vs = await vectorOf()
      if (vs === undefined) return 0
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select r.connection_id, r.connector, r.type, r.id, ${CONTENT} as content,
                  md5(${CONTENT}) as hash
           from ${s}.records r
           left join ${s}.embeddings e on e.tenant = r.tenant
             and e.connection_id = r.connection_id and e.connector = r.connector
             and e.type = r.type and e.id = r.id
           where r.tenant = $1 and not r.deleted and btrim(${CONTENT}, E' \\n\\t') <> ''
             and (e.id is null or e.hash <> md5(${CONTENT}))
           order by r.sort_at desc limit $2`,
          [tenant, Math.min(5000, Math.max(1, Math.trunc(limit)))],
        ),
      )
      return embedRows(tenant, vs, rows)
    },
  }
  return store
}
