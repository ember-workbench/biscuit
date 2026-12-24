// The state of each sync resource of a connection.
import type { Context } from './context.js'
import { StoreError } from './errors.js'
import { SYNC_COLUMNS, toSyncState } from './rows.js'
import type { PostgresStore } from './store.js'
import { text, time } from './values.js'

export type SyncMethods = Pick<PostgresStore, 'getSyncState' | 'setSyncState' | 'listSyncStates'>

export function syncMethods({ s, withConnection }: Context): SyncMethods {
  return {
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
  }
}
