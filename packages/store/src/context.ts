// How each statement reaches the database: the tenant, the transaction and row level security.
import type { Db } from './db.js'

export interface Context {
  readonly db: Db
  /** The quoted schema. */
  readonly s: string
  /** Runs statements of one tenant. With row level security: in a transaction that sets the tenant. */
  scoped<T>(tenant: string, work: (tx: Db) => Promise<T>, atomic?: boolean): Promise<T>
  /** A read that crosses tenants on purpose. */
  system<T>(work: (tx: Db) => Promise<T>): Promise<T>
  /**
   * For a method that has a connection id and no tenant: reads the tenant of the connection,
   * then runs `work` in that tenant. Returns `undefined` when no such connection exists.
   */
  withConnection<T>(
    connectionId: string,
    work: (tx: Db, tenant: string) => Promise<T>,
  ): Promise<T | undefined>
}

const setTenant = (tx: Db, tenant: string, system: boolean) =>
  tx.query(
    `select set_config('biscuit.tenant', $1, true), set_config('biscuit.system', $2, true)`,
    [tenant, system ? 'on' : 'off'],
  )

export function contextOf(db: Db, s: string, rls: boolean): Context {
  const tenantOf = async (tx: Db, connectionId: string): Promise<string | undefined> => {
    const { rows } = await tx.query<{ tenant: string }>(
      `select tenant from ${s}.connections where id = $1`,
      [connectionId],
    )
    return rows[0]?.tenant
  }

  return {
    db,
    s,

    async scoped(tenant, work, atomic = false) {
      if (!rls && !atomic) return work(db)
      return db.transaction(async tx => {
        if (rls) await setTenant(tx, tenant, false)
        return work(tx)
      })
    },

    async system(work) {
      if (!rls) return work(db)
      return db.transaction(async tx => {
        await setTenant(tx, '', true)
        return work(tx)
      })
    },

    async withConnection(connectionId, work) {
      if (!rls) {
        const tenant = await tenantOf(db, connectionId)
        return tenant === undefined ? undefined : work(db, tenant)
      }
      return db.transaction(async tx => {
        await setTenant(tx, '', true)
        const tenant = await tenantOf(tx, connectionId)
        if (tenant === undefined) return undefined
        await setTenant(tx, tenant, false)
        return work(tx, tenant)
      })
    },
  }
}
