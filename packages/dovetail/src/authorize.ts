// The `authorize` hook of a Dovetail server, for the rooms of Biscuit.
import { isArray, isPlainObject, isString } from '@sindresorhus/is'
import { isBiscuitError } from '@biscuit-ts/core'
import type { Biscuit, Caller, Policy, Visibility } from '@biscuit-ts/core'
import { isBiscuitRoom, parseRoomName, type RoomParts } from './names.js'

/** The actions of the Dovetail `authorize` hook. */
export type RoomAction = 'join' | 'write'

export interface AuthorizeRoomOptions<U> {
  /**
   * The Biscuit caller of a Dovetail user. Return `undefined` for a user that has no access.
   * The tenant must come from the session of the host app, never from the client.
   */
  readonly caller: (user: U) => Caller | undefined | Promise<Caller | undefined>
  /**
   * Optional: a policy to ask in place of the runtime. Without it, the hook calls
   * `biscuit.visibility`, so the policy of `createBiscuit` decides who can join: the same
   * decision as a query. With no policy at all, a join is refused, but in development mode.
   */
  readonly policy?: Pick<Policy, 'filterQuery'>
  /** Decides the rooms that are not Biscuit rooms. Default: refuse. */
  readonly otherRooms?: (
    user: U | null,
    room: string,
    action: RoomAction,
  ) => boolean | Promise<boolean>
  /** Gets an error of a hook. The join is refused. */
  readonly onError?: (error: unknown) => void
}

/** A room holds the records of each connection of the connector. So each must be visible. */
function connectionsCover(connections: unknown, connectionIds: readonly string[]): boolean {
  if (connections === undefined) return true
  if (!isArray(connections) || connectionIds.length === 0) return false
  return connectionIds.every(id => connections.includes(id))
}

function scopesCover(scopes: unknown, room: RoomParts): boolean {
  if (scopes === undefined) return true
  if (!isPlainObject(scopes)) return false
  const allowed = Object.hasOwn(scopes, room.connector) ? scopes[room.connector] : undefined
  if (allowed === 'all') return true
  return isArray(allowed) && room.scope !== undefined && allowed.includes(room.scope)
}

/** `true` when the visibility shows each record of the room. */
export function visibilityCovers(
  visibility: Visibility,
  room: RoomParts,
  connectionIds: readonly string[],
): boolean {
  if (!isPlainObject(visibility)) return false
  const { connections, scopes } = visibility
  return connectionsCover(connections, connectionIds) && scopesCover(scopes, room)
}

type RoomRuntime = Pick<Biscuit, 'mode' | 'store' | 'connectors'> &
  Partial<Pick<Biscuit, 'visibility'>>

/** `true` for a caller of the tenant of the room. */
const isOfTenant = (caller: Caller | undefined, tenant: string): caller is Caller =>
  isString(caller?.tenant) && caller.tenant.trim() !== '' && caller.tenant === tenant

/** What the policy shows the caller of the connector. */
async function visibilityFor<U>(
  biscuit: RoomRuntime,
  { policy }: AuthorizeRoomOptions<U>,
  connector: string,
  caller: Caller,
): Promise<Visibility | 'refuse'> {
  const query = { connectors: [connector] }
  if (policy) return policy.filterQuery(query, caller)
  // A runtime object with no `visibility` (an older one, or a partial fake).
  if (!biscuit.visibility) return biscuit.mode === 'development' ? {} : 'refuse'
  try {
    return await biscuit.visibility(query, caller)
  } catch (error) {
    // A refusal of the policy, or no policy: a plain "no", not a fault to report.
    if (isBiscuitError(error, 'REFUSED') || isBiscuitError(error, 'NO_POLICY')) return 'refuse'
    throw error
  }
}

/** The ids of the connections of the connector, but the removed ones. */
async function connectionIdsOf(biscuit: RoomRuntime, { tenant, connector }: RoomParts) {
  const connections = await biscuit.store.listConnections(tenant, { connector })
  return connections
    .filter(connection => connection.status !== 'removed')
    .map(connection => connection.id)
}

async function canJoin<U>(
  biscuit: RoomRuntime,
  options: AuthorizeRoomOptions<U>,
  user: U,
  room: string,
): Promise<boolean> {
  const parts = parseRoomName(room)
  if (!parts || !biscuit.connectors.has(parts.connector)) return false
  const caller = await options.caller(user)
  if (!isOfTenant(caller, parts.tenant)) return false
  const visibility = await visibilityFor(biscuit, options, parts.connector, caller)
  if (visibility === 'refuse' || !isPlainObject(visibility)) return false
  const ids = visibility.connections === undefined ? [] : await connectionIdsOf(biscuit, parts)
  return visibilityCovers(visibility, parts, ids)
}

/**
 * Makes the `authorize(user, room, action)` hook of a Dovetail server.
 *
 * - A client can never `write` to a Biscuit room. Only the server publishes there.
 * - A `join` needs a user, a caller of the tenant of the room, and a `filterQuery` answer
 *   that shows the connector and the scope of the room. The answer comes from
 *   `biscuit.visibility`, or from the `policy` option when it is set.
 * - Each doubt and each error is a refusal.
 */
export function authorizeRoom<U = { id: string }>(
  biscuit: RoomRuntime,
  options: AuthorizeRoomOptions<U>,
): (user: U | null, room: string, action: RoomAction) => Promise<boolean> {
  return async (user, room, action) => {
    try {
      if (!isBiscuitRoom(room)) return (await options.otherRooms?.(user, room, action)) === true
      if (action !== 'join' || user === null || user === undefined) return false
      return await canJoin(biscuit, options, user, room)
    } catch (error) {
      try {
        options.onError?.(error)
      } catch {
        // Still a refusal.
      }
      return false
    }
  }
}
