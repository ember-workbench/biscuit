// The claims of the memory store: the webhook deliveries and the leases.
import { randomUUID } from 'node:crypto'
import { isNumber, isString } from '@sindresorhus/is'
import { BiscuitError } from './errors.js'
import type { Store } from './types.js'

function leaseTtl(ttlMs: unknown): number {
  if (!isNumber(ttlMs) || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new BiscuitError('INVALID_INPUT', 'The ttl of a lease must be a number above 0.')
  }
  return ttlMs
}

type ClaimStore = Required<Pick<Store, 'claimDelivery' | 'releaseDelivery'>> & Pick<Store, 'lease'>

export function claimStore(now: () => Date): ClaimStore {
  const deliveries = new Set<string>()
  const leases = new Map<string, { token: string; expiresAt: number }>()
  return {
    async claimDelivery(connector, deliveryId) {
      if (!connector || !deliveryId) {
        throw new BiscuitError('INVALID_INPUT', 'A delivery needs a connector and an id.')
      }
      const key = `${connector}\n${deliveryId}`
      if (deliveries.has(key)) return false
      deliveries.add(key)
      return true
    },
    async releaseDelivery(connector, deliveryId) {
      deliveries.delete(`${connector}\n${deliveryId}`)
    },
    async lease(key, ttlMs) {
      if (!isString(key) || key === '') {
        throw new BiscuitError('INVALID_INPUT', 'A lease needs a key.')
      }
      const ttl = leaseTtl(ttlMs)
      const held = leases.get(key)
      // The clock of the store decides, like the database clock of the Postgres store.
      if (held && held.expiresAt > now().getTime()) return undefined
      const token = randomUUID()
      leases.set(key, { token, expiresAt: now().getTime() + ttl })
      return {
        token,
        async renew(next) {
          const current = leases.get(key)
          if (current?.token !== token || current.expiresAt <= now().getTime()) return false
          current.expiresAt = now().getTime() + leaseTtl(next ?? ttl)
          return true
        },
        async release() {
          if (leases.get(key)?.token === token) leases.delete(key)
        },
      }
    },
  }
}
