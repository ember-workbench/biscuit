// The query of the memory store: which rows match, their order, and the cursor.
import { isArray, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import { BiscuitError } from './errors.js'
import { copy, sameJson, time } from './memory-util.js'
import type { Link, Query, QueryPage, RecordRef, StoredRecord, Visibility } from './types.js'
import { getPath, refKey, sameRef } from './util.js'

export const DEFAULT_QUERY_LIMIT = 50
export const MAX_QUERY_LIMIT = 500

function visible(record: StoredRecord, visibility: Visibility): boolean {
  if (visibility.connections && !visibility.connections.includes(record.connectionId)) return false
  if (visibility.scopes) {
    // A connector with no entry is hidden: the list says what the caller can see.
    if (!Object.hasOwn(visibility.scopes, record.connector)) return false
    const scopes = visibility.scopes[record.connector]
    if (scopes === 'all') return true
    if (!isArray(scopes)) return false
    return record.scope !== undefined && scopes.includes(record.scope)
  }
  return true
}

function searchScore(record: StoredRecord, terms: readonly string[]): number {
  const title = (record.title ?? '').toLowerCase()
  const text = (record.text ?? '').toLowerCase()
  let score = 0
  for (const term of terms) {
    const inTitle = title.split(term).length - 1
    const inText = text.split(term).length - 1
    if (inTitle + inText === 0) return 0
    score += inTitle * 3 + inText
  }
  return score
}

/** The sort keys of a row: the score (for `relevance`), the time, then a key that is unique. */
type SortKey = readonly [score: number, time: number, tie: string]
type Order = NonNullable<Query['order']>

function compareKeys(order: Order, a: SortKey, b: SortKey): number {
  let diff = order === 'relevance' ? b[0] - a[0] : 0
  if (diff === 0) diff = order === 'updated-asc' ? a[1] - b[1] : b[1] - a[1]
  if (diff !== 0) return diff
  if (a[2] === b[2]) return 0
  // The unique key runs the same way as the time.
  const up = a[2] < b[2] ? -1 : 1
  return order === 'updated-asc' ? up : -up
}

function decodeCursor(cursor: string, order: Order): SortKey {
  const bad = () => new BiscuitError('INVALID_INPUT', 'The cursor does not belong to this query.')
  let data: unknown
  try {
    data = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw bad()
  }
  if (!isPlainObject(data) || data.o !== order || !isArray(data.k)) throw bad()
  const [score, at, tie] = data.k
  if (!isNumber(score) || !isNumber(at) || !isString(tie)) throw bad()
  return [score, at, tie]
}

interface QueryPlan {
  readonly query: Query
  /** The words of the search, in lower case. */
  readonly terms: readonly string[]
  readonly since: number | undefined
  readonly where: readonly (readonly [path: string, expected: unknown])[]
  /** The keys of the records that have a link to `linkedTo`. */
  readonly linked?: ReadonlySet<string> | undefined
}

/** Reads the query. Throws for a `where` path that names nothing. */
export function planOf(query: Query): QueryPlan {
  const terms = (query.search ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const since = query.updatedSince === undefined ? undefined : time(query.updatedSince)
  const where = Object.entries(query.where ?? {})
  for (const [path] of where) {
    if (path === '' || path.split('.').includes('')) {
      throw new BiscuitError(
        'INVALID_INPUT',
        'A `where` path must be a dot path with no empty part.',
      )
    }
  }
  return { query, terms, since, where }
}

/** The other end of each link of a record. */
export function linkedKeys(links: readonly Link[], ref: RecordRef): ReadonlySet<string> {
  return new Set(links.map(link => refKey(sameRef(link.from, ref) ? link.to : link.from)))
}

const changedAt = ({ updatedAt, syncedAt }: StoredRecord): number => time(updatedAt ?? syncedAt)

/** `true` when the record has the connector, the type and the id of the query. */
function isNamed(record: StoredRecord, { connectors, shared, type, ids }: Query): boolean {
  if (connectors && !connectors.includes(record.connector)) return false
  if (type !== undefined && (shared ? record.shared?.type : record.type) !== type) return false
  return !ids || ids.includes(record.id)
}

function matches(record: StoredRecord, { query, linked, since, where }: QueryPlan): boolean {
  if (!isNamed(record, query)) return false
  if (linked && !linked.has(refKey(record))) return false
  if (since !== undefined && changedAt(record) < since) return false
  const base: unknown = query.shared ? record.shared : record.data
  // Strict equality at the path. A scalar does not match a list that holds it.
  return where.every(([path, expected]) => sameJson(getPath(base, path), expected))
}

interface Row {
  readonly record: StoredRecord
  readonly key: SortKey
}

/** The row of a record, with its score for a search. `undefined`: the search does not find it. */
function rowOf(record: StoredRecord, terms: readonly string[]): Row | undefined {
  const score = terms.length > 0 ? searchScore(record, terms) : 0
  if (terms.length > 0 && score === 0) return undefined
  return {
    record: terms.length > 0 ? { ...record, score } : record,
    key: [
      score,
      changedAt(record),
      JSON.stringify([record.connector, record.type, record.id, record.connectionId]),
    ],
  }
}

function limitOf({ limit }: Query): number {
  const wanted = Math.trunc(isNumber(limit) ? limit : DEFAULT_QUERY_LIMIT)
  return Math.min(Math.max(1, wanted), MAX_QUERY_LIMIT)
}

/** One page of the rows that match and that the caller can see. */
export function queryRows(
  records: readonly StoredRecord[],
  plan: QueryPlan,
  visibility: Visibility,
): QueryPage {
  const { query, terms } = plan
  const found = records
    .filter(record => visible(record, visibility) && matches(record, plan))
    .map(record => rowOf(record, terms))
    .filter(row => row !== undefined)
  const order: Order = query.order ?? (terms.length > 0 ? 'relevance' : 'updated-desc')
  found.sort((a, b) => compareKeys(order, a.key, b.key))

  const limit = limitOf(query)
  // A keyset cursor: the sort keys of the last row. A row that comes or goes between two
  // pages does not move the rows after it.
  let rest = found
  if (query.cursor !== undefined) {
    const last = decodeCursor(query.cursor, order)
    rest = found.filter(item => compareKeys(order, last, item.key) < 0)
  }
  const page = rest.slice(0, limit)
  const result = page.map(item => copy(item.record))
  if (rest.length <= limit) return { records: result }
  const cursor = JSON.stringify({ o: order, k: page.at(-1)!.key })
  return { records: result, cursor: Buffer.from(cursor).toString('base64url') }
}
