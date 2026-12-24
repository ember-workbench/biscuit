import { isArray, isString } from '@sindresorhus/is'
import { BiscuitError } from './errors.js'
import { approvalStore } from './memory-approvals.js'
import { claimStore } from './memory-claims.js'
import { linkStore } from './memory-links.js'
import { linkedKeys, MAX_QUERY_LIMIT, planOf, queryRows } from './memory-query.js'
import { copy, need, sameJson, time } from './memory-util.js'
import { refKey, sameRef, toRef } from './util.js'
import type {
  Connection,
  Credentials,
  MirrorRecord,
  Query,
  QueryPage,
  RecordRef,
  Store,
  StoredRecord,
  SyncState,
  Visibility,
} from './types.js'

export { DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT } from './memory-query.js'

export interface MemoryStoreOptions {
  readonly now?: () => Date
}

/** The fields that make a record "changed". `syncedAt` is not one of them. */
function sameRecord(a: MirrorRecord, b: MirrorRecord): boolean {
  return (
    sameJson(a.data, b.data) &&
    sameJson(a.shared, b.shared) &&
    a.url === b.url &&
    a.title === b.title &&
    a.text === b.text &&
    a.scope === b.scope &&
    time(a.updatedAt) === time(b.updatedAt)
  )
}

/** The place of a connection in the list: the oldest is first. */
type Place = readonly [createdAt: string, id: string]

const placeOf = ({ createdAt, id }: Connection): Place => [createdAt, id]

const isBefore = (a: Place, b: Place): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])

function decodePlace(cursor: string): Place {
  let data: unknown
  try {
    data = JSON.parse(Buffer.from(cursor, 'base64url').toString())
  } catch {
    // Falls to the error below.
  }
  if (isArray(data) && isString(data[0]) && isString(data[1])) return [data[0], data[1]]
  throw new BiscuitError('INVALID_INPUT', 'The cursor is not valid.')
}

/**
 * A complete store in memory, for tests and development. Nothing is encrypted or kept.
 *
 * It follows the same contract as the Postgres store of `@biscuit-ts/store`, and runs the same
 * conformance suite. Two things differ on purpose: search is a substring match with no stemming,
 * and there is no semantic search.
 */
export function memoryStore(options: MemoryStoreOptions = {}): Store {
  const now = options.now ?? (() => new Date())
  const connections = new Map<string, Connection>()
  const credentials = new Map<string, Credentials>()
  /** One row for each record of each connection: two accounts can hold the same record. */
  const records = new Map<string, StoredRecord>()
  const syncStates = new Map<string, SyncState>()
  /** Counts the writes, so two copies with one `syncedAt` still have a newest one. */
  let writes = 0
  const written = new Map<string, number>()

  const recordKey = (tenant: string, connectionId: string, ref: RecordRef): string =>
    JSON.stringify([tenant, connectionId, ref.connector, ref.type, ref.id])
  const ownConnection = (tenant: string, id: string): Connection | undefined => {
    const connection = connections.get(id)
    return connection?.tenant === tenant ? connection : undefined
  }
  /** The tenant comes from the stored connection, not from the object of the caller. */
  const mustOwn = (tenant: string, id: string): void => {
    if (ownConnection(tenant, id)) return
    throw new BiscuitError('NOT_FOUND', `Connection ${id} was not found in this tenant.`)
  }
  /** Each copy of a record that a connection of the tenant holds. */
  const copies = (tenant: string, ref: RecordRef): [string, StoredRecord][] =>
    [...records].filter(([, record]) => record.tenant === tenant && sameRef(record, ref))
  /** Removes a row. `false`: it was not there. */
  const forget = (key: string): boolean => {
    if (!records.delete(key)) return false
    written.delete(key)
    return true
  }
  /** Writes a row. `false`: the same content is there, so the row and its `syncedAt` stay. */
  const put = (key: string, row: StoredRecord): boolean => {
    const before = records.get(key)
    if (before && sameRecord(before, row)) return false
    records.set(key, copy(row))
    written.set(key, ++writes)
    return true
  }

  const { unlink, ...linkMethods } = linkStore((tenant, ref) => copies(tenant, ref).length > 0)

  const store: Store = {
    ...linkMethods,
    ...claimStore(now),
    ...approvalStore(now),

    async createConnection(connection, secret) {
      need(connection.tenant)
      if (connections.has(connection.id)) {
        throw new BiscuitError('INVALID_INPUT', `Connection ${connection.id} exists already.`)
      }
      const stamp = now().toISOString()
      const created: Connection = { ...copy(connection), createdAt: stamp, updatedAt: stamp }
      connections.set(created.id, created)
      credentials.set(created.id, copy(secret))
      return copy(created)
    },
    async getConnection(tenant, id) {
      const connection = ownConnection(need(tenant), id)
      return connection ? copy(connection) : undefined
    },
    async listConnections(tenant, filter = {}) {
      need(tenant)
      return [...connections.values()]
        .filter(
          connection =>
            connection.tenant === tenant &&
            (filter.connector === undefined || connection.connector === filter.connector) &&
            (filter.userId === undefined || connection.userId === filter.userId),
        )
        .map(copy)
    },
    async findConnections(connector, account) {
      return [...connections.values()]
        .filter(connection => connection.connector === connector && connection.account === account)
        .map(copy)
    },
    async updateConnection(tenant, id, patch) {
      const connection = ownConnection(need(tenant), id)
      if (!connection) throw new BiscuitError('NOT_FOUND', `Connection ${id} was not found.`)
      const updated: Connection = {
        ...connection,
        ...(patch.status === undefined ? {} : { status: patch.status }),
        ...(patch.scopes === undefined ? {} : { scopes: [...patch.scopes] }),
        ...(patch.meta === undefined ? {} : { meta: copy(patch.meta) }),
        ...(patch.accountLabel === undefined ? {} : { accountLabel: patch.accountLabel }),
        updatedAt: now().toISOString(),
      }
      connections.set(id, updated)
      return copy(updated)
    },
    async removeConnection(tenant, id) {
      if (!ownConnection(need(tenant), id)) return
      connections.delete(id)
      credentials.delete(id)
      for (const [key, state] of syncStates) if (state.connectionId === id) syncStates.delete(key)
      const gone: RecordRef[] = []
      for (const [key, record] of records) {
        if (record.connectionId !== id) continue
        records.delete(key)
        written.delete(key)
        gone.push(toRef(record))
      }
      // The links of records that only this connection held go with it.
      unlink(tenant, gone)
    },
    async getCredentials(connectionId) {
      const secret = credentials.get(connectionId)
      return secret ? copy(secret) : undefined
    },
    async setCredentials(connectionId, secret) {
      if (!connections.has(connectionId)) {
        throw new BiscuitError('NOT_FOUND', `Connection ${connectionId} was not found.`)
      }
      credentials.set(connectionId, copy(secret))
    },

    async applyChanges(connection, changes) {
      const tenant = need(connection.tenant)
      mustOwn(tenant, connection.id)
      const changed = new Map<string, RecordRef>()
      const gone: RecordRef[] = []
      const syncedAt = now().toISOString()
      for (const change of changes) {
        if (change.op === 'refetch') continue
        const ref = toRef(change.op === 'upsert' ? change.record : change.ref)
        const key = recordKey(tenant, connection.id, ref)
        const removes = change.op === 'delete' || change.record.deleted
        // A delete of a record that is not there changes nothing.
        const done = removes
          ? forget(key)
          : put(key, { ...change.record, tenant, connectionId: connection.id, syncedAt })
        if (!done) continue
        if (removes) gone.push(ref)
        changed.set(refKey(ref), ref)
      }
      unlink(tenant, gone)
      return [...changed.values()]
    },
    async getRecord(tenant, ref) {
      // Two connections of a tenant can hold the same record: the newest copy wins.
      const newest = copies(need(tenant), ref).sort(
        ([keyA, a], [keyB, b]) =>
          time(b.syncedAt) - time(a.syncedAt) ||
          (written.get(keyB) ?? 0) - (written.get(keyA) ?? 0),
      )[0]
      return newest ? copy(newest[1]) : undefined
    },
    async query(tenant, query: Query, visibility: Visibility): Promise<QueryPage> {
      need(tenant)
      const plan = planOf(query)
      const { linkedTo } = query
      const linked = linkedTo && linkedKeys(await store.links(tenant, linkedTo), linkedTo)
      const own = [...records.values()].filter(record => record.tenant === tenant)
      return queryRows(own, { ...plan, linked }, visibility)
    },
    async getSyncState(connectionId, resource) {
      const state = syncStates.get(`${connectionId}\n${resource}`)
      return state ? copy(state) : undefined
    },
    async setSyncState(state) {
      syncStates.set(`${state.connectionId}\n${state.resource}`, copy(state))
    },
    async listSyncStates(connectionId) {
      return [...syncStates.values()].filter(state => state.connectionId === connectionId).map(copy)
    },
    async listSyncableConnections(options = {}) {
      const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 100)), MAX_QUERY_LIMIT)
      const after = options.cursor === undefined ? undefined : decodePlace(options.cursor)
      const rows = [...connections.values()]
        .filter(connection => connection.status !== 'removed')
        .filter(connection => !after || isBefore(after, placeOf(connection)))
        .sort((a, b) => (isBefore(placeOf(a), placeOf(b)) ? -1 : 1))
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return {
        connections: page.map(copy),
        ...(rows.length > limit && last
          ? { cursor: Buffer.from(JSON.stringify(placeOf(last))).toString('base64url') }
          : {}),
      }
    },
  }
  return store
}
