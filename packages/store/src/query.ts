// The query of the mirror: the filters, the search, the order and the keyset cursor.
import { createHash } from 'node:crypto'
import type { Json, Query, QueryPage } from '@biscuit-ts/core'
import { isNumber, isPlainObject, isString } from '@sindresorhus/is'
import type { Context } from './context.js'
import type { Row } from './db.js'
import type { Embeddings } from './embeddings.js'
import { StoreError } from './errors.js'
import { RECORD_COLUMNS, SORT_KEY, toRecord } from './rows.js'
import type { PostgresStore, PostgresStoreOptions } from './store.js'
import { json, need, paramsOf, refKey, requireTime, text, type Param } from './values.js'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500

type Visibility = Parameters<PostgresStore['query']>[2]
type Order = NonNullable<Query['order']>

/** The part of the score of the vector, and what the vector search adds. */
export interface SemanticWeights {
  readonly weight: number
  readonly candidates: number
  readonly minSimilarity: number
}

export function semanticWeights(semantic: PostgresStoreOptions['semantic'] = {}): SemanticWeights {
  return {
    weight: Math.min(1, Math.max(0, semantic.weight ?? 0.5)),
    candidates: Math.min(1000, Math.max(1, Math.trunc(semantic.candidates ?? 100))),
    minSimilarity: semantic.minSimilarity ?? 0,
  }
}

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

/** Builds the object that `data @> object` needs for a dot path: `a.b` and 1 give `{a:{b:1}}`. */
function nest(path: readonly string[], value: Json): Json {
  let result: Json = value
  for (let index = path.length - 1; index >= 0; index--) result = { [path[index]!]: result }
  return result
}

/** One entry of `where`: the value at a dot path of the data, or of the shared record. */
function whereCondition(column: string, path: string, value: Json, p: Param): string {
  const parts = path.split('.')
  if (path === '' || parts.some(part => part === ''))
    throw new StoreError('INVALID', 'A `where` path must be a dot path with no empty part.')
  const scalar = value === null || !(Array.isArray(value) || isPlainObject(value))
  // A scalar under object keys: containment, which the GIN index serves. An array, an
  // object or an array index in the path: plain equality at the path.
  if (scalar && !parts.some(part => /^\d+$/.test(part)))
    return `${column} @> ${p(json(nest(parts, value)))}::jsonb`
  return `${column} #> ${p(parts)}::text[] = ${p(json(value))}::jsonb`
}

/** The records that have a link to or from one record. */
function linkCondition(s: string, linkedTo: NonNullable<Query['linkedTo']>, p: Param): string {
  const c = p(linkedTo.connector)
  const t = p(linkedTo.type)
  const i = p(linkedTo.id)
  return `(
          exists (select 1 from ${s}.links l where l.tenant = r.tenant
            and l.from_connector = ${c} and l.from_type = ${t} and l.from_id = ${i}
            and l.to_connector = r.connector and l.to_type = r.type and l.to_id = r.id)
          or exists (select 1 from ${s}.links l where l.tenant = r.tenant
            and l.to_connector = ${c} and l.to_type = ${t} and l.to_id = ${i}
            and l.from_connector = r.connector and l.from_type = r.type and l.from_id = r.id))`
}

/** What the query asks for. */
function queryConditions(s: string, query: Query, p: Param): string[] {
  const conditions: string[] = []
  if (query.connectors) conditions.push(`r.connector = any(${p([...query.connectors])}::text[])`)
  if (query.type !== undefined)
    conditions.push(`${query.shared ? 'r.shared_type' : 'r.type'} = ${p(query.type)}`)
  const column = query.shared ? 'r.shared' : 'r.data'
  for (const [path, value] of Object.entries(query.where ?? {}))
    conditions.push(whereCondition(column, path, value, p))
  if (query.ids) conditions.push(`r.id = any(${p([...query.ids])}::text[])`)
  if (query.linkedTo) conditions.push(linkCondition(s, query.linkedTo, p))
  if (query.updatedSince !== undefined)
    conditions.push(
      `r.sort_at >= ${p(requireTime(query.updatedSince, '`updatedSince`'))}::timestamptz`,
    )
  return conditions
}

/** What the caller can see. A connector that `scopes` does not name is not visible. */
function visibleConditions(visibility: Visibility, p: Param): string[] {
  const conditions: string[] = []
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
  return conditions
}

function orderOf({ order }: Query, search: string | undefined): Order {
  if (search !== undefined) return order ?? 'relevance'
  return order === undefined || order === 'relevance' ? 'updated-desc' : order
}

function limitOf({ limit }: Query): number {
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(isNumber(limit) ? limit : DEFAULT_LIMIT)))
}

/** A hash of the query, for its cursor. */
function hashOf(tenant: string, query: Query, search: string | undefined): string {
  return createHash('sha256')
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
}

/** The order of the rows, and the columns that make it total. */
interface Keys {
  readonly order: Order
  readonly hash: string
  readonly columns: readonly string[]
  readonly direction: 'asc' | 'desc'
}

/**
 * A keyset cursor: the sort keys of the last row. Each key sorts the same way, so one row
 * comparison finds the next page, and a row that arrives between pages moves none.
 */
function keysOf(order: Order, hash: string): Keys {
  const columns = ['sort_at', 'connection_id', 'connector', 'type', 'id']
  if (order === 'relevance') columns.unshift('score')
  return { order, hash, columns, direction: order === 'updated-asc' ? 'asc' : 'desc' }
}

/** One key of a cursor, as a value of its column. */
function keyValue(column: string, key: string | number, p: Param): string {
  if (column === 'score') return `${p(Number(key))}::float8`
  if (column !== 'sort_at') return p(String(key))
  // The text of the time, with its microseconds: a `Date` would lose them.
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(String(key)))
    throw new StoreError('INVALID', 'The cursor does not belong to this query.')
  return `${p(key)}::timestamptz`
}

/** The condition for the rows after the cursor. */
function afterCursor(cursor: string | undefined, keys: Keys, p: Param): string {
  if (cursor === undefined) return ''
  const { columns, direction } = keys
  const { k } = decodeCursor(cursor, keys.order, keys.hash, columns.length)
  const values = k.map((key, index) => keyValue(columns[index]!, key, p))
  return `where (${columns.join(', ')}) ${direction === 'asc' ? '>' : '<'} (${values.join(', ')})`
}

function nextCursor(row: Row, { order, hash }: Keys): string {
  const k: (string | number)[] = [
    row.sort_key as string,
    row.connection_id as string,
    row.connector as string,
    row.type as string,
    row.id as string,
  ]
  if (order === 'relevance') k.unshift(Number(row.score))
  return encodeCursor({ o: order, h: hash, k })
}

/** The rows of a query before the order and the cursor. */
interface Source {
  readonly from: string
  readonly withClause: string
}

export function queryMethod(
  { s, scoped }: Context,
  { vectorOf, embedSearch }: Embeddings,
  language: string,
  { weight, candidates, minSimilarity }: SemanticWeights,
): PostgresStore['query'] {
  /** The text matches, and with embeddings also the nearest records. */
  const searchSource = async (
    tenant: string,
    search: string,
    conditions: readonly string[],
    p: Param,
  ): Promise<Source> => {
    const tsq = `websearch_to_tsquery('${language}', ${p(text(search))})`
    const vs = await vectorOf()
    const queryVector = vs === undefined ? undefined : await embedSearch(search)
    if (queryVector === undefined) {
      const from = `select r.*, ts_rank(r.search, ${tsq}, 32)::float8 as score
                  from ${s}.records r where ${conditions.join(' and ')} and r.search @@ ${tsq}`
      return { from, withClause: '' }
    }
    const distance = `e.embedding operator("${vs}".<=>) ${p(queryVector)}::"${vs}".vector`
    const withClause = `with sem as (
            -- A zero vector has no direction: its similarity is NaN, which counts as 0.
            select e.connection_id, e.connector, e.type, e.id,
              coalesce(nullif(1 - (${distance}), 'NaN'::float8), 0) as sim
            from ${s}.embeddings e
            join ${s}.records r on r.tenant = e.tenant and r.connection_id = e.connection_id
              and r.connector = e.connector and r.type = e.type and r.id = e.id
            where e.tenant = ${p(tenant)} and ${conditions.join(' and ')}
            order by ${distance} limit ${candidates})`
    const min = p(minSimilarity)
    const from = `select r.*, (${p(1 - weight)}::float8 * ts_rank(r.search, ${tsq}, 32)
                    + ${p(weight)}::float8 * greatest(coalesce(sem.sim, 0), 0))::float8 as score
                  from ${s}.records r
                  left join sem on sem.connection_id = r.connection_id
                    and sem.connector = r.connector and sem.type = r.type and sem.id = r.id
                    and sem.sim > ${min}::float8
                  where ${conditions.join(' and ')} and (r.search @@ ${tsq} or sem.id is not null)`
    return { from, withClause }
  }

  return async (tenant, query, visibility) => {
    need(tenant)
    const params: unknown[] = []
    const p = paramsOf(params)
    const conditions = [
      `r.tenant = ${p(tenant)}`,
      'not r.deleted',
      ...queryConditions(s, query, p),
      ...visibleConditions(visibility, p),
    ]
    const search = query.search?.trim() || undefined
    const keys = keysOf(orderOf(query, search), hashOf(tenant, query, search))
    const { columns, direction } = keys
    const limit = limitOf(query)
    const { from, withClause } =
      search === undefined
        ? {
            from: `select r.* from ${s}.records r where ${conditions.join(' and ')}`,
            withClause: '',
          }
        : await searchSource(tenant, search, conditions, p)
    const after = afterCursor(query.cursor, keys, p)
    const sql = `${withClause}
        select ${RECORD_COLUMNS}, ${SORT_KEY}${search === undefined ? '' : ', score'}
        from (${from}) q ${after}
        order by ${columns.map(name => `${name} ${direction}`).join(', ')}
        limit ${limit + 1}`
    const { rows } = await scoped(tenant, tx => tx.query(sql, params))
    const page = rows.slice(0, limit)
    const records = page.map(row => toRecord(row, search !== undefined))
    if (rows.length <= limit) return { records }
    return { records, cursor: nextCursor(page[page.length - 1]!, keys) } satisfies QueryPage
  }
}
