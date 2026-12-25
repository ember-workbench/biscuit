// The columns that the store reads, and the objects of the contract that it makes of a row.
import type {
  Approval,
  Connection,
  Json,
  Link,
  MirrorRecord,
  RecordRef,
  StoredRecord,
  SyncState,
} from '@biscuit-ts/core'
import type { Row } from './db.js'
import { iso } from './values.js'

export const RECORD_COLUMNS = `tenant, connection_id, connector, type, id, data, shared, url, title, text,
  scope, updated_at, synced_at, deleted`
export const SORT_KEY = `to_char(sort_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as sort_key`
export const CONNECTION_COLUMNS = `id, tenant, connector, kind, user_id, account, account_label, status,
  scopes, meta, created_at, updated_at`
export const SYNC_COLUMNS = `connection_id, resource, cursor, phase, last_run_at, next_run_at, error, records`
export const APPROVAL_COLUMNS = `id, tenant, action, input, connection_id, caller, risk, reason, state,
  created_at, decided_at, decided_by, result, error`
/** The rows of a JSON list of refs. `param` is the placeholder of the list. */
export const refSet = (param: string): string =>
  `jsonb_to_recordset(${param}::jsonb) as x(connector text, type text, id text)`

export const refOf = (row: Row): RecordRef => ({
  connector: row.connector as string,
  type: row.type as string,
  id: row.id as string,
})

export function toConnection(row: Row): Connection {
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

export function toRecord(row: Row, scored: boolean): StoredRecord {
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

export function toLink(row: Row): Link {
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

export function toSyncState(row: Row): SyncState {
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

export function toApproval(row: Row): Approval {
  return {
    id: row.id as string,
    tenant: row.tenant as string,
    action: row.action as string,
    input: row.input === null ? undefined : row.input,
    connectionId: row.connection_id as string,
    caller: row.caller as Approval['caller'],
    risk: row.risk as Approval['risk'],
    ...optional<'reason', string>('reason', row.reason),
    state: row.state as Approval['state'],
    createdAt: iso(row.created_at)!,
    ...optional<'decidedAt', string>('decidedAt', iso(row.decided_at)),
    ...optional<'decidedBy', string>('decidedBy', row.decided_by),
    ...optional<'result', unknown>('result', row.result),
    ...optional<'error', string>('error', row.error),
  }
}
