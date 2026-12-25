// The delivery ids of the webhooks, and the leases of the jobs. Neither one has a tenant.
import { randomUUID } from 'node:crypto'
import { isNumber, isString } from '@sindresorhus/is'
import type { Context } from './context.js'
import { StoreError } from './errors.js'
import type { PostgresStore } from './store.js'

const PURGE_EVERY = 500

function leaseTtl(ttlMs: unknown): number {
  if (!isNumber(ttlMs) || !Number.isFinite(ttlMs) || ttlMs <= 0)
    throw new StoreError('INVALID', 'The ttl of a lease must be a number above 0.')
  return ttlMs
}

export type DeliveryMethods = Pick<
  PostgresStore,
  'claimDelivery' | 'releaseDelivery' | 'lease' | 'purgeDeliveries'
>

/** `purge` runs as a side effect of many claims. */
export function deliveryMethods(
  { db, s }: Context,
  deliveryTtlMs: number,
  purge: () => Promise<number>,
): DeliveryMethods {
  let claims = 0
  return {
    async claimDelivery(connector, deliveryId) {
      if (!connector || !deliveryId)
        throw new StoreError('INVALID', 'A delivery needs a connector and an id.')
      if (++claims % PURGE_EVERY === 0) await purge().catch(() => 0)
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
  }
}
