// The writes of the mirror, and the read of one record.
import type { Change, MirrorRecord, RecordRef } from '@biscuit-ts/core'
import type { Context } from './context.js'
import type { Db } from './db.js'
import type { Embeddings } from './embeddings.js'
import { StoreError } from './errors.js'
import { RECORD_COLUMNS, refOf, refSet, toRecord } from './rows.js'
import type { PostgresStore } from './store.js'
import { chunks, json, need, pgCode, refKey, time } from './values.js'

export type MirrorMethods = Pick<PostgresStore, 'applyChanges' | 'getRecord'>

type Write = Exclude<Change, { op: 'refetch' }>

/** The last change of a record wins. One statement cannot write a row twice. */
function lastChanges(changes: readonly Change[]): Write[] {
  const last = new Map<string, Write>()
  for (const change of changes) {
    if (change.op === 'refetch') continue
    const key = refKey(change.op === 'upsert' ? change.record : change.ref)
    last.delete(key)
    last.set(key, change)
  }
  return [...last.values()]
}

/** The row of a record, for `upsertSql`. */
function upsertRow(record: MirrorRecord): object {
  return {
    connector: record.connector,
    type: record.type,
    id: record.id,
    data: record.data ?? null,
    ...optionalColumns(record),
    updated_at: time(record.updatedAt),
    deleted: record.deleted === true,
  }
}

function optionalColumns({ shared, url, title, text, scope }: MirrorRecord): object {
  return {
    shared: shared ?? null,
    url: url ?? null,
    title: title ?? null,
    text: text ?? null,
    scope: scope ?? null,
  }
}

/** The refs that a write changed. */
interface Changed {
  readonly all: RecordRef[]
  /** Not deleted: these get an embedding. */
  readonly live: RecordRef[]
}

const upsertSql = (s: string): string => `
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

const tombstoneSql = (s: string): string => `
update ${s}.records r set deleted = true, synced_at = now()
from ${refSet('$3')}
where r.tenant = $1 and r.connection_id = $2 and r.connector = x.connector and r.type = x.type
  and r.id = x.id and not r.deleted
returning r.connector, r.type, r.id`

/** Removes the links of refs that no connection of the tenant holds as a live record. */
const unlinkSql = (s: string): string => `
with gone as (
  select x.connector, x.type, x.id from ${refSet('$2')}
  where not exists (
    select 1 from ${s}.records r
    where r.tenant = $1 and r.connector = x.connector and r.type = x.type and r.id = x.id
      and not r.deleted)
)
delete from ${s}.links l using gone g
where l.tenant = $1 and (
  (l.from_connector = g.connector and l.from_type = g.type and l.from_id = g.id) or
  (l.to_connector = g.connector and l.to_type = g.type and l.to_id = g.id))`

const deleteVectorsSql = (s: string): string => `delete from ${s}.embeddings e using ${refSet('$3')}
                   where e.tenant = $1 and e.connection_id = $2 and e.connector = x.connector
                     and e.type = x.type and e.id = x.id`

/** Writes the changes in one transaction. `vectors`: the store keeps embeddings. */
const writeBatch = async (
  tx: Db,
  s: string,
  [tenant, connectionId]: readonly [string, string],
  { upserts, deletes, vectors }: { upserts: object[]; deletes: RecordRef[]; vectors: boolean },
): Promise<Changed> => {
  const live: RecordRef[] = []
  const gone: RecordRef[] = []
  const all = new Map<string, RecordRef>()
  for (const batch of chunks(upserts)) {
    const { rows } = await tx.query(upsertSql(s), [tenant, connectionId, json(batch)])
    for (const row of rows) {
      const ref = refOf(row)
      all.set(refKey(ref), ref)
      ;(row.deleted === true ? gone : live).push(ref)
    }
  }
  for (const batch of chunks(deletes)) {
    const { rows } = await tx.query(tombstoneSql(s), [tenant, connectionId, json(batch)])
    const refs = rows.map(refOf)
    for (const ref of refs) all.set(refKey(ref), ref)
    gone.push(...refs)
  }
  for (const batch of chunks(gone)) {
    await tx.query(unlinkSql(s), [tenant, json(batch)])
    if (vectors) await tx.query(deleteVectorsSql(s), [tenant, connectionId, json(batch)])
  }
  return { all: [...all.values()], live }
}

export function mirrorMethods(
  { s, scoped }: Context,
  { vectorOf, embedRefs }: Embeddings,
): MirrorMethods {
  return {
    async applyChanges(connection, changes) {
      const tenant = need(connection.tenant)
      const upserts: object[] = []
      const deletes: RecordRef[] = []
      for (const change of lastChanges(changes)) {
        if (change.op === 'upsert') upserts.push(upsertRow(change.record))
        else {
          const { connector, type, id } = change.ref
          deletes.push({ connector, type, id })
        }
      }
      if (upserts.length === 0 && deletes.length === 0) return []

      const batch = { upserts, deletes, vectors: (await vectorOf()) !== undefined }
      const changed = await scoped(
        tenant,
        tx => writeBatch(tx, s, [tenant, connection.id], batch),
        true,
      ).catch((error: unknown) => {
        if (pgCode(error) === '23503')
          throw new StoreError('NOT_FOUND', `No connection ${connection.id} in this tenant.`)
        throw error
      })
      // After the commit: a slow or failed `embed` must not hold or undo the write.
      await embedRefs(tenant, connection.id, changed.live)
      return changed.all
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
  }
}
