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
const resourceKey = (ref: ResourceIdentifier): string => JSON.stringify([ref.type, ref.id])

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
  const debounceMs = options.debounceMs ?? 50
  const maxBatch = Math.max(1, options.maxBatch ?? 200)
  const maxBatchBytes = options.maxBatchBytes ?? 256_000
  const rememberMax = options.remember ?? 50_000
  const stats = { published: 0, removed: 0, errors: 0 }
  /** Room → resource key → the last op. A later op of one resource replaces the earlier one. */
  const queue = new Map<string, Map<string, Pending>>()
  /** Record → where it went, for the delete. The oldest entry goes first. */
  const remembered = new Map<string, { rooms: string[]; refs: ResourceIdentifier[] }>()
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

  function remember(key: string, rooms: string[], refs: ResourceIdentifier[]): void {
    remembered.delete(key)
    remembered.set(key, { rooms, refs })
    while (remembered.size > rememberMax) {
      const oldest = remembered.keys().next().value
      if (oldest === undefined) break
      remembered.delete(oldest)
    }
  }

  function upsert(record: StoredRecord, tenant: string, connection: Connection): void {
    const made = options.room
      ? options.room(record, tenant, connection)
      : roomName(tenant, record.connector, record.scope)
    const rooms = [...new Set(isString(made) ? [made] : made)]
    const mapped = options.resource ? options.resource(record) : defaultResources(record)
    const resources = isArray(mapped)
      ? [...(mapped as readonly JsonApiResource[])]
      : [mapped as JsonApiResource]
    const key = refKey(tenant, record)
    const before = remembered.get(key)
    const refs = resources.map(resource => ({ type: resource.type, id: resource.id }))
    for (const room of rooms) {
      for (const resource of resources) enqueue(room, { op: 'upsert', resource })
    }
    // A record that moved to another scope leaves its old rooms. A resource that the mapping
    // does not make any more leaves each room.
    const kept = new Set(refs.map(resourceKey))
    for (const room of before?.rooms ?? []) {
      for (const ref of before?.refs ?? []) {
        if (rooms.includes(room) && kept.has(resourceKey(ref))) continue
        enqueue(room, { op: 'delete', ref })
      }
    }
    remember(key, rooms, refs)
    const seenKey = JSON.stringify([tenant, record.connector])
    let seen = roomsSeen.get(seenKey)
    if (!seen) roomsSeen.set(seenKey, (seen = new Set()))
    for (const room of rooms) seen.add(room)
  }

  /**
   * `scoped`: the event had a `removed` entry for the ref, so `scope` is the scope the record
   * had (`undefined`: it had none). Then the room comes from the scope, and no memory is needed.
   */
  function remove(ref: RecordRef, tenant: string, scoped: boolean, scope?: string): void {
    const key = refKey(tenant, ref)
    const known = remembered.get(key)
    remembered.delete(key)
    let rooms: string[]
    if (scoped && !options.room) {
      // The rooms this mirror sent the record to are added: they can only be the same room,
      // or a room that still shows the record.
      rooms = [...new Set([roomName(tenant, ref.connector, scope), ...(known?.rooms ?? [])])]
    } else {
      // No scope in the event (an older runtime), or a `room` option that needs the whole
      // record. With no memory of the record (after a restart), the delete goes to each room
      // of the connector that this mirror knows.
      rooms = known?.rooms ?? [
        ...new Set([
          roomName(tenant, ref.connector),
          ...(roomsSeen.get(JSON.stringify([tenant, ref.connector])) ?? []),
        ]),
      ]
    }
    let refs = known?.refs
    if (!refs) {
      refs = [{ type: resourceType(ref.connector, ref.type), id: ref.id }]
      const shared = biscuit.connectors
        .get(ref.connector)
        ?.types.find(type => type.name === ref.type)?.shared
      if (shared) refs.push({ type: sharedResourceType(shared), id: sharedResourceId(ref) })
    }
    for (const room of rooms)
      for (const target of refs) enqueue(room, { op: 'delete', ref: target })
  }

  function send(): void {
    const batch = [...queue]
    queue.clear()
    for (const [room, ops] of batch) {
      let resources: JsonApiResource[] = []
      let bytes = 0
      const publish = (): void => {
        if (resources.length === 0) return
        const data = resources
        resources = []
        bytes = 0
        try {
          dovetail.publish(room, { data })
          stats.published += data.length
          return
        } catch (error) {
          if (data.length === 1) {
            report(error, { phase: 'publish', room })
            return
          }
        }
        // One bad resource must not hold back the rest of the batch: send each alone.
        for (const resource of data) {
          try {
            dovetail.publish(room, { data: [resource] })
            stats.published += 1
          } catch (error) {
            report(error, { phase: 'publish', room })
          }
        }
      }
      for (const pending of ops.values()) {
        if (pending.op === 'delete') {
          // Keep the order of the feed: what waits goes before the delete.
          publish()
          try {
            dovetail.remove(room, pending.ref)
            stats.removed += 1
          } catch (error) {
            report(error, { phase: 'remove', room })
          }
          continue
        }
        let size: number
        try {
          size = JSON.stringify(pending.resource).length
        } catch (error) {
          // A mapping of the host app made it. `send` runs in a timer, so a throw ends the process.
          report(error, { phase: 'publish', room })
          continue
        }
        if (
          resources.length >= maxBatch ||
          (resources.length > 0 && bytes + size > maxBatchBytes)
        ) {
          publish()
        }
        resources.push(pending.resource)
        bytes += size
      }
      publish()
    }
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

  const off = biscuit.onChange(({ tenant, connection, records, deleted, removed }) => {
    if (stopped) return
    for (const record of records) {
      try {
        upsert(record, tenant, connection)
      } catch (error) {
        const { connector, type, id } = record
        report(error, { phase: 'map', tenant, ref: { connector, type, id } })
      }
    }
    const scopes = new Map<string, string | undefined>()
    for (const entry of removed ?? []) scopes.set(refKey(tenant, entry.ref), entry.scope)
    for (const ref of deleted) {
      try {
        const key = refKey(tenant, ref)
        remove(ref, tenant, scopes.has(key), scopes.get(key))
      } catch (error) {
        report(error, { phase: 'map', tenant, ref })
      }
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
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      send()
    },
    stop() {
      stopped = true
      off()
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      queue.clear()
    },
  }
}
