// The queries of the mirror, with what the policy lets the caller see.
import { isFunction, isPlainObject } from '@sindresorhus/is'
import type { Biscuit } from './biscuit.js'
import { BiscuitError } from './errors.js'
import { tenantOf, type Runtime } from './runtime.js'
import type {
  Caller,
  Link,
  Query,
  QueryPage,
  RecordRef,
  StoredRecord,
  Visibility,
} from './types.js'
import { refGroups, refKey, sameRef } from './util.js'

export function mirrorOf(
  { store, policy }: Runtime,
  mode: Biscuit['mode'],
): Pick<Biscuit, 'query' | 'visibility' | 'get' | 'links'> {
  async function visibilityOf(query: Query, caller: Caller): Promise<Visibility> {
    tenantOf(caller)
    if (!policy || !isFunction(policy.filterQuery)) {
      if (mode === 'development') return {}
      throw new BiscuitError('NO_POLICY', 'No policy is set, so the query is refused.')
    }
    const answer = await policy.filterQuery(query, caller)
    if (!isPlainObject(answer)) {
      throw new BiscuitError('REFUSED', 'The policy refused the query.')
    }
    return answer
  }

  async function runQuery(query: Query, caller: Caller): Promise<QueryPage> {
    const tenant = tenantOf(caller)
    const visibility = await visibilityOf(query, caller)
    const page = await store.query(tenant, query, visibility)
    // A second check: no row of another tenant leaves, whatever the store did.
    const records = page.records.filter(record => record.tenant === tenant)
    return page.cursor === undefined ? { records } : { records, cursor: page.cursor }
  }

  async function getRecord(ref: RecordRef, caller: Caller): Promise<StoredRecord | undefined> {
    const page = await runQuery(
      { connectors: [ref.connector], type: ref.type, ids: [ref.id], limit: 1 },
      caller,
    )
    return page.records.find(record => sameRef(record, ref))
  }

  /** The records of a query. A query that the policy refuses shows none. */
  async function visibleRecords(query: Query, caller: Caller): Promise<readonly StoredRecord[]> {
    try {
      return (await runQuery(query, caller)).records
    } catch (error) {
      if (error instanceof BiscuitError && error.code === 'REFUSED') return []
      throw error
    }
  }

  async function linksOf(ref: RecordRef, caller: Caller): Promise<readonly Link[]> {
    const tenant = tenantOf(caller)
    if (!(await getRecord(ref, caller))) return []
    const all = await store.links(tenant, ref)
    // Only a link whose other end the caller can see.
    const others = all.map(link => (sameRef(link.from, ref) ? link.to : link.from))
    const seen = new Set<string>([refKey(ref)])
    for (const { connector, type, ids } of refGroups(others)) {
      const query = { connectors: [connector], type, ids, limit: 100 }
      for (const record of await visibleRecords(query, caller)) seen.add(refKey(record))
    }
    return all.filter(link => seen.has(refKey(link.from)) && seen.has(refKey(link.to)))
  }

  return { query: runQuery, visibility: visibilityOf, get: getRecord, links: linksOf }
}
