// The connections and their sealed credentials.
import type { Credentials } from '@biscuit-ts/core'
import { isArray, isString } from '@sindresorhus/is'
import type { Context } from './context.js'
import { openCredentials, sealCredentials, type EncryptionKeys } from './crypto.js'
import type { Db } from './db.js'
import { StoreError } from './errors.js'
import { CONNECTION_COLUMNS, toConnection } from './rows.js'
import type { PostgresStore } from './store.js'
import { json, need, pgCode } from './values.js'

const MAX_PAGE = 500

const aad = (tenant: string, connectionId: string) => JSON.stringify([tenant, connectionId])

/** The last id of a page, from its cursor. */
function lastId(cursor: string): string {
  try {
    const data: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString())
    if (isArray(data) && isString(data[0])) return data[0]
  } catch {
    // Falls to the error below.
  }
  throw new StoreError('INVALID', 'The cursor is not valid.')
}

export type ConnectionMethods = Pick<
  PostgresStore,
  | 'createConnection'
  | 'getConnection'
  | 'listConnections'
  | 'findConnections'
  | 'updateConnection'
  | 'removeConnection'
  | 'listSyncableConnections'
>

export type CredentialMethods = Pick<
  PostgresStore,
  'getCredentials' | 'setCredentials' | 'reencryptCredentials'
>

/** Writes the credentials of a connection, sealed for its tenant and its id. */
type WriteCredentials = (
  tx: Db,
  tenant: string,
  connectionId: string,
  credentials: Credentials,
) => Promise<unknown>

function writer(s: string, keys: EncryptionKeys): WriteCredentials {
  return (tx, tenant, connectionId, credentials) =>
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
}

export function connectionMethods(
  { s, scoped, system }: Context,
  keys: EncryptionKeys,
): ConnectionMethods {
  const writeCredentials = writer(s, keys)
  return {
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

    async listSyncableConnections(page = {}) {
      const limit = Math.min(Math.max(1, Math.trunc(page.limit ?? 100)), MAX_PAGE)
      const after = page.cursor === undefined ? undefined : lastId(page.cursor)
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
  }
}

export function credentialMethods(
  { s, scoped, system, withConnection }: Context,
  keys: EncryptionKeys,
): CredentialMethods {
  const writeCredentials = writer(s, keys)

  /** Seals the row again with the current key. `false`: another process did it already. */
  const reseal = (tenant: string, connectionId: string): Promise<boolean> =>
    scoped(
      tenant,
      async tx => {
        const { rows } = await tx.query<{ sealed: Uint8Array }>(
          `select sealed from ${s}.credentials
               where tenant = $1 and connection_id = $2 and key_id <> $3 for update`,
          [tenant, connectionId, keys.currentKeyId],
        )
        if (!rows[0]) return false
        const credentials = openCredentials(rows[0].sealed, keys, aad(tenant, connectionId))
        await writeCredentials(tx, tenant, connectionId, credentials)
        return true
      },
      true,
    )

  return {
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
        if (await reseal(row.tenant, row.connection_id)) count++
      }
      return count
    },
  }
}
