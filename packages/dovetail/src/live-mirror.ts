// Sends each change of the Biscuit mirror to the store feed of Dovetail rooms (FR-11).
import { isArray, isString } from '@sindresorhus/is'
import type { Biscuit, Connection, RecordRef, StoredRecord } from '@biscuit-ts/core'
import { resourceType, roomName, sharedResourceId, sharedResourceType } from './names.js'
import { defaultResources, type JsonApiResource, type ResourceIdentifier } from './resource.js'

/**
 * The part of a `DovetailServer` that the mirror uses. A server with a bus and no `listen()`
 * fits: its `publish` goes to the members on the other servers.
 */
export interface DovetailPublisher {
  publish(room: string, document: { data: JsonApiResource[] }): unknown
  remove(room: string, ref: ResourceIdentifier): unknown
}

export interface LiveMirrorError {
  /** `map`: an option function threw. `publish`, `remove`: Dovetail threw. */
  readonly phase: 'map' | 'publish' | 'remove'
  readonly room?: string
  readonly tenant?: string
  readonly ref?: RecordRef
}

export interface LiveMirrorOptions {
  /** The rooms of a record. Default: `biscuit/<tenant>/<connector>:<scope or 'all'>`. */
  readonly room?: (
    record: StoredRecord,
    tenant: string,
    connection: Connection,
  ) => string | readonly string[]
  /**
   * The resources of a record. Default: the native resource, and the shared resource when the
   * record has a shared type. Return `[]` to keep a record out of the feed.
   */
  readonly resource?: (record: StoredRecord) => JsonApiResource | readonly JsonApiResource[]
  /** How long the mirror collects changes before it sends them, in ms. Default 50. `0`: at once. */
  readonly debounceMs?: number
  /** The most resources in one `publish`. Default 200. */
  readonly maxBatch?: number
  /** The most JSON characters of the resources in one `publish`. Default 256000. */
  readonly maxBatchBytes?: number
  /**
   * How many records the mirror remembers, to find the rooms of a delete. Default 50000. The
   * memory is the fallback: a change event with `removed` (each event of the runtime has it)
   * names the scope of a deleted record, so the delete finds its room with no memory. A `room`
   * option of your own still needs the memory, because it maps a whole record.
   */
  readonly remember?: number
  /** Gets each failure. The sync goes on. The error never holds a token. */
  readonly onError?: (error: unknown, context: LiveMirrorError) => void
}

export interface LiveMirror {
  /** Sends what waits, now. Resolves when Dovetail has it. */
  flush(): Promise<void>
  /** Stops the listener and drops what waits. Call `flush()` first to send it. */
  stop(): void
  readonly stats: { published: number; removed: number; errors: number }
}

type Pending =
  | { readonly op: 'upsert'; readonly resource: JsonApiResource }
  | { readonly op: 'delete'; readonly ref: ResourceIdentifier }

const refKey = (tenant: string, ref: RecordRef): string =>
  JSON.stringify([tenant, ref.connector, ref.type, ref.id])
const connectorKey = (tenant: string, connector: string): string =>
  JSON.stringify([tenant, connector])
const resourceKey = (ref: ResourceIdentifier): string => JSON.stringify([ref.type, ref.id])
const holderKey = (room: string, ref: ResourceIdentifier): string =>
  JSON.stringify([room, ref.type, ref.id])

const limitsOf = (options: LiveMirrorOptions) => ({
  debounceMs: options.debounceMs ?? 50,
  maxBatch: Math.max(1, options.maxBatch ?? 200),
  maxBatchBytes: options.maxBatchBytes ?? 256_000,
  rememberMax: options.remember ?? 50_000,
})

/** Where a record went: the rooms, and the resources in each room. */
interface Sent {
  readonly rooms: string[]
  readonly refs: ResourceIdentifier[]
}

/** The rooms of a record, each one time. */
function roomsOf(
  { room }: LiveMirrorOptions,
  record: StoredRecord,
  tenant: string,
  connection: Connection,
): string[] {
  const made = room
    ? room(record, tenant, connection)
    : roomName(tenant, record.connector, record.scope)
  return [...new Set(isString(made) ? [made] : made)]
}

function resourcesOf({ resource }: LiveMirrorOptions, record: StoredRecord): JsonApiResource[] {
  const mapped = resource ? resource(record) : defaultResources(record)
  return isArray(mapped) ? [...(mapped as readonly JsonApiResource[])] : [mapped as JsonApiResource]
}

/**
 * The resources that a client must drop. A record that moved to another scope leaves its old
 * rooms. A resource that the mapping does not make any more leaves each room.
 */
function leftBehind(
  before: Sent | undefined,
  now: Sent,
): { room: string; ref: ResourceIdentifier }[] {
  if (!before) return []
  const kept = new Set(now.refs.map(resourceKey))
  return before.rooms.flatMap(room =>
    before.refs
      .filter(ref => !now.rooms.includes(room) || !kept.has(resourceKey(ref)))
      .map(ref => ({ room, ref })),
  )
}

/**
 * How many remembered records make a resource in a room. Only for a `resource` option: a default
 * resource belongs to one record.
 */
function holderCounts({ resource }: LiveMirrorOptions) {
  const counts = new Map<string, number>()
  const addOne = (key: string, step: 1 | -1): void => {
    const count = (counts.get(key) ?? 0) + step
    if (count > 0) counts.set(key, count)
    else counts.delete(key)
  }
  return {
    add(sent: Sent | undefined, step: 1 | -1): void {
      if (!sent || !resource) return
      for (const room of sent.rooms) {
        for (const ref of sent.refs) addOne(holderKey(room, ref), step)
      }
    },
    has: (room: string, ref: ResourceIdentifier): boolean => counts.has(holderKey(room, ref)),
  }
}

/** The default resources of a ref: the native one, and the shared one when the type has it. */
function defaultRefs(
  connectors: Biscuit['connectors'],
  { connector, type, id }: RecordRef,
): ResourceIdentifier[] {
  const native = { type: resourceType(connector, type), id }
  const shared = connectors.get(connector)?.types.find(({ name }) => name === type)?.shared
  if (!shared) return [native]
  return [
    native,
    { type: sharedResourceType(shared), id: sharedResourceId({ connector, type, id }) },
  ]
}

/**
 * Subscribes to `biscuit.onChange`. Each changed record goes to its rooms as a JSON:API upsert,
 * and each deleted record as a remove. A failure here never fails the sync: the listener does
 * not throw and does not wait for Dovetail.
 */
export function liveMirror(
  biscuit: Pick<Biscuit, 'onChange' | 'connectors'>,
  dovetail: DovetailPublisher,
  options: LiveMirrorOptions = {},
): LiveMirror {
  const { debounceMs, maxBatch, maxBatchBytes, rememberMax } = limitsOf(options)
  const stats = { published: 0, removed: 0, errors: 0 }
  /** Room → resource key → the last op. A later op of one resource replaces the earlier one. */
  const queue = new Map<string, Map<string, Pending>>()
  /** Record → where it went, for the delete. The oldest entry goes first. */
  const remembered = new Map<string, Sent>()
  const holders = holderCounts(options)
  /** Tenant and connector → the rooms that this mirror sent to. */
  const roomsSeen = new Map<string, Set<string>>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  function report(error: unknown, context: LiveMirrorError): void {
    stats.errors += 1
    try {
      options.onError?.(error, context)
    } catch {
      // A broken error handler must not break the sync.
    }
  }

  function enqueue(room: string, pending: Pending): void {
    let ops = queue.get(room)
    if (!ops) queue.set(room, (ops = new Map()))
    const key = resourceKey(pending.op === 'upsert' ? pending.resource : pending.ref)
    // Delete and set again, so the map keeps the order of the last change.
    ops.delete(key)
    ops.set(key, pending)
  }

  function forget(key: string): void {
    holders.add(remembered.get(key), -1)
    remembered.delete(key)
  }

  function remember(key: string, sent: Sent): void {
    forget(key)
    remembered.set(key, sent)
    holders.add(sent, 1)
    while (remembered.size > rememberMax) {
      const oldest = remembered.keys().next().value
      if (oldest === undefined) break
      forget(oldest)
    }
  }

  function seeRooms(key: string, rooms: readonly string[]): void {
    let seen = roomsSeen.get(key)
    if (!seen) roomsSeen.set(key, (seen = new Set()))
    for (const room of rooms) seen.add(room)
  }

  function upsert(record: StoredRecord, tenant: string, connection: Connection): void {
    const rooms = roomsOf(options, record, tenant, connection)
    const resources = resourcesOf(options, record)
    const key = refKey(tenant, record)
    const sent = { rooms, refs: resources.map(({ type, id }) => ({ type, id })) }
    for (const room of rooms) {
      for (const resource of resources) enqueue(room, { op: 'upsert', resource })
    }
    const before = remembered.get(key)
    remember(key, sent)
    for (const { room, ref } of leftBehind(before, sent)) {
      // Another record of the room can make the same resource, for example an assignee.
      if (rooms.includes(room) && holders.has(room, ref)) continue
      enqueue(room, { op: 'delete', ref })
    }
    seeRooms(connectorKey(tenant, record.connector), rooms)
  }

  /** The rooms of a delete that has no scope, or that a `room` option of the host app maps. */
  function knownRooms(known: Sent | undefined, tenant: string, connector: string): string[] {
    if (known) return known.rooms
    // With no memory of the record (after a restart), the delete goes to each room of the
    // connector that this mirror knows.
    const seen = roomsSeen.get(connectorKey(tenant, connector)) ?? []
    return [...new Set([roomName(tenant, connector), ...seen])]
  }

  /**
   * `scoped`: the event had a `removed` entry for the ref, so `scope` is the scope the record
   * had (`undefined`: it had none). Then the room comes from the scope, and no memory is needed.
   */
  function remove(ref: RecordRef, tenant: string, scoped: boolean, scope?: string): void {
    const key = refKey(tenant, ref)
    const known = remembered.get(key)
    forget(key)
    // The rooms this mirror sent the record to are added to the room of the scope: they can
    // only be the same room, or a room that still shows the record.
    const rooms =
      scoped && !options.room
        ? new Set([roomName(tenant, ref.connector, scope), ...(known?.rooms ?? [])])
        : knownRooms(known, tenant, ref.connector)
    const refs = known ? known.refs : defaultRefs(biscuit.connectors, ref)
    for (const room of rooms)
      for (const target of refs) enqueue(room, { op: 'delete', ref: target })
  }

  /** One `publish`. It gives the error of Dovetail, and does not throw. */
  function tryPublish(room: string, data: JsonApiResource[]): { error: unknown } | undefined {
    try {
      dovetail.publish(room, { data })
      stats.published += data.length
      return undefined
    } catch (error) {
      return { error }
    }
  }

  function publish(room: string, data: JsonApiResource[]): void {
    if (data.length === 0) return
    const failed = tryPublish(room, data)
    if (!failed) return
    if (data.length === 1) return report(failed.error, { phase: 'publish', room })
    // One bad resource must not hold back the rest of the batch: send each alone.
    for (const resource of data) publish(room, [resource])
  }

  function removeOne(room: string, ref: ResourceIdentifier): void {
    try {
      dovetail.remove(room, ref)
      stats.removed += 1
    } catch (error) {
      report(error, { phase: 'remove', room })
    }
  }

  /** The JSON characters of a resource. `undefined`, with a report, when it is not JSON. */
  function sizeOf(room: string, resource: JsonApiResource): number | undefined {
    try {
      return JSON.stringify(resource).length
    } catch (error) {
      // A mapping of the host app made it. `send` runs in a timer, so a throw ends the process.
      report(error, { phase: 'publish', room })
      return undefined
    }
  }

  function sendRoom(room: string, ops: Iterable<Pending>): void {
    let resources: JsonApiResource[] = []
    let bytes = 0
    const publishBatch = (): void => {
      const data = resources
      resources = []
      bytes = 0
      publish(room, data)
    }
    const add = (resource: JsonApiResource): void => {
      const size = sizeOf(room, resource)
      if (size === undefined) return
      const isFull = resources.length >= maxBatch || bytes + size > maxBatchBytes
      if (isFull) publishBatch()
      resources.push(resource)
      bytes += size
    }
    for (const pending of ops) {
      if (pending.op === 'upsert') add(pending.resource)
      else {
        // Keep the order of the feed: what waits goes before the delete.
        publishBatch()
        removeOne(room, pending.ref)
      }
    }
    publishBatch()
  }

  function send(): void {
    const batch = [...queue]
    queue.clear()
    for (const [room, ops] of batch) sendRoom(room, ops.values())
  }

  function schedule(): void {
    if (queue.size === 0) return
    if (debounceMs <= 0) {
      send()
      return
    }
    if (timer !== undefined) return
    // A fixed window, not a sliding one: a long burst still goes out each `debounceMs`.
    timer = setTimeout(() => {
      timer = undefined
      send()
    }, debounceMs)
    // The timer must not keep a worker process alive.
    ;(timer as { unref?: () => void }).unref?.()
  }

  function clearTimer(): void {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  /** Runs one step for a record or a ref. A failure is reported, and the next one runs. */
  function mapOne(tenant: string, ref: RecordRef, step: () => void): void {
    try {
      step()
    } catch (error) {
      report(error, { phase: 'map', tenant, ref })
    }
  }

  const off = biscuit.onChange(({ tenant, connection, records, deleted, removed }) => {
    if (stopped) return
    for (const record of records) {
      const { connector, type, id } = record
      mapOne(tenant, { connector, type, id }, () => upsert(record, tenant, connection))
    }
    const scopes = new Map((removed ?? []).map(({ ref, scope }) => [refKey(tenant, ref), scope]))
    for (const ref of deleted) {
      mapOne(tenant, ref, () => {
        const key = refKey(tenant, ref)
        remove(ref, tenant, scopes.has(key), scopes.get(key))
      })
    }
    try {
      schedule()
    } catch (error) {
      report(error, { phase: 'publish', tenant })
    }
  })

  return {
    stats,
    async flush() {
      clearTimer()
      send()
    },
    stop() {
      stopped = true
      off()
      clearTimer()
      queue.clear()
    },
  }
}
