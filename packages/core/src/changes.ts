// The changes of the mirror: from a webhook or a sync, into the store, to the listeners.
import { isArray, isFunction } from '@sindresorhus/is'
import type { Biscuit, WebhookResponse } from './biscuit.js'
import type { Contexts } from './contexts.js'
import { BiscuitError } from './errors.js'
import { linkRecords } from './links.js'
import { tenantOf, type Runtime } from './runtime.js'
import type {
  Change,
  ChangeListener,
  Connection,
  Connector,
  RecordRef,
  RemovedRecord,
  StoredRecord,
  SyncContext,
  WebhookRequest,
} from './types.js'
import { refGroups, refKey, toRef } from './util.js'

type Resolved = Exclude<Change, { op: 'refetch' }>
type WebhookSpec = NonNullable<Connector['webhooks']>

const refOf = (change: Change): RecordRef => (change.op === 'upsert' ? change.record : change.ref)
const removes = (change: Resolved): boolean =>
  change.op === 'delete' || Boolean(change.record.deleted)

/** The refs whose last change removes them, and each ref that a change can remove. */
function removedRefs(changes: readonly Resolved[]): {
  wasDeleted: ReadonlySet<string>
  doomed: readonly RecordRef[]
} {
  const wasDeleted = new Set<string>()
  const doomed = new Map<string, RecordRef>()
  for (const change of changes) {
    const ref = refOf(change)
    const key = refKey(ref)
    if (removes(change)) {
      wasDeleted.add(key)
      doomed.set(key, toRef(ref))
    } else {
      wasDeleted.delete(key)
    }
  }
  return { wasDeleted, doomed: [...doomed.values()] }
}

/** Adds the scope that a tombstone states, for a record that the store never had. */
function addStatedScopes(scopes: Map<string, string>, changes: readonly Resolved[]): void {
  for (const change of changes) {
    if (change.op !== 'upsert' || !change.record.deleted) continue
    const { scope } = change.record
    const key = refKey(change.record)
    if (!scopes.has(key) && scope !== undefined) scopes.set(key, scope)
  }
}

/** Checks the request. A response: it is the answer, and nothing is applied. */
async function verified(
  spec: WebhookSpec,
  request: WebhookRequest,
  context: ReturnType<Runtime['authContext']>,
): Promise<WebhookResponse | undefined> {
  try {
    return (await spec.verify(request, context))?.response
  } catch (error) {
    if (error instanceof BiscuitError && error.code === 'WEBHOOK_SIGNATURE') {
      return { status: 401, body: 'Invalid signature' }
    }
    // Nothing was verified, so nothing is applied.
    return { status: 500, body: 'The webhook could not be verified' }
  }
}

export function changesOf(
  { store, connectors, connectorOf, authContext, options }: Runtime,
  { contextFor }: Contexts,
): Pick<Biscuit, 'webhook' | 'apply' | 'onChange'> {
  const personRules = options.personRules ?? []
  const listeners = new Set<ChangeListener>()

  /** The scope of the copy that this connection holds, for each ref the store has. */
  async function scopesBefore(
    connection: Connection,
    refs: readonly RecordRef[],
  ): Promise<Map<string, string>> {
    const scopes = new Map<string, string>()
    for (const { connector, type, ids } of refGroups(refs)) {
      const query = { connectors: [connector], type, ids, limit: 100 }
      // Best effort: a store that cannot answer leaves the scope absent. The delete still runs.
      const page = await store
        .query(connection.tenant, query, { connections: [connection.id] })
        .catch(() => undefined)
      for (const record of page?.records ?? []) {
        if (record.scope !== undefined) scopes.set(refKey(record), record.scope)
      }
    }
    return scopes
  }

  /** Reads one record again. `undefined`: there is no way to read it. */
  async function refetched(
    connector: Connector,
    context: () => SyncContext,
    ref: RecordRef,
  ): Promise<Resolved | undefined> {
    const resource = connector.sync?.find(
      candidate => isFunction(candidate.fetch) && candidate.types.includes(ref.type),
    )
    // With no way to read it again, the change is dropped. The next poll gets the record.
    if (!resource?.fetch) return undefined
    const record = await resource.fetch(context(), ref)
    return record ? { op: 'upsert', record } : { op: 'delete', ref: toRef(ref) }
  }

  /** Checks each change, and reads the records that a change only names. */
  async function resolve(
    connection: Connection,
    connector: Connector,
    changes: readonly Change[],
  ): Promise<Resolved[]> {
    const resolved: Resolved[] = []
    let context: SyncContext | undefined
    const once = (): SyncContext => (context ??= contextFor(connection))
    for (const change of changes) {
      const ref = refOf(change)
      if (ref.connector !== connector.id) {
        throw new BiscuitError(
          'INVALID_INPUT',
          `A change of "${ref.connector}" cannot go through a "${connector.id}" connection.`,
        )
      }
      const next = change.op === 'refetch' ? await refetched(connector, once, ref) : change
      if (next) resolved.push(next)
    }
    return resolved
  }

  /** Writes the changes. Returns the records that are new or changed, and the ones that are gone. */
  async function write(
    connection: Connection,
    changes: readonly Resolved[],
  ): Promise<{ records: StoredRecord[]; removed: RemovedRecord[] }> {
    const { wasDeleted, doomed } = removedRefs(changes)
    // The scope of each record that a change can remove, read before the store forgets it.
    const scopes = await scopesBefore(connection, doomed)
    addStatedScopes(scopes, changes)

    const records: StoredRecord[] = []
    const removed: RemovedRecord[] = []
    for (const ref of await store.applyChanges(connection, changes)) {
      const key = refKey(ref)
      const record = wasDeleted.has(key) ? undefined : await store.getRecord(connection.tenant, ref)
      if (record && !record.deleted) {
        records.push(record)
        continue
      }
      const scope = scopes.get(key)
      removed.push({
        ref: toRef(ref),
        ...(scope === undefined ? {} : { scope }),
        connectionId: connection.id,
      })
    }
    return { records, removed }
  }

  /** Tells each listener, and then throws the first error. */
  async function notify(event: Parameters<ChangeListener>[0]): Promise<void> {
    let failure: { error: unknown } | undefined
    for (const listener of [...listeners]) {
      try {
        await listener({ ...event })
      } catch (error) {
        failure ??= { error }
      }
    }
    if (failure) throw failure.error
  }

  async function apply(connection: Connection, changes: readonly Change[]): Promise<void> {
    const tenant = tenantOf({ tenant: connection.tenant })
    const connector = connectorOf(connection.connector)
    const resolved = await resolve(connection, connector, changes)
    if (resolved.length === 0) return
    const { records, removed } = await write(connection, resolved)
    if (records.length === 0 && removed.length === 0) return
    const deleted = removed.map(({ ref }) => toRef(ref))
    await linkRecords({
      store,
      connectors: connectors.values(),
      personRules,
      tenant,
      records,
      deleted,
    })
    await notify({ tenant, connection, records, deleted, removed })
  }

  /** Applies the changes of a request to each connection of its account. */
  async function deliver(
    connector: Connector,
    spec: WebhookSpec,
    request: WebhookRequest,
  ): Promise<WebhookResponse> {
    const account = spec.account(request)
    if (account === undefined) return { status: 200, body: 'Ignored' }
    const found = await store.findConnections(connector.id, account)
    const targets = found.filter(
      connection =>
        connection.connector === connector.id &&
        connection.account === account &&
        connection.status !== 'removed',
    )
    for (const connection of targets) {
      const changes = await spec.changes(request, contextFor(connection))
      if (isArray(changes) && changes.length > 0) await apply(connection, changes)
    }
    return { status: 200, body: targets.length > 0 ? 'OK' : 'No connection' }
  }

  /** Releases a claim, when the store can do that: the service sends the delivery again. */
  async function release(connectorId: string, deliveryId: string | undefined): Promise<void> {
    if (deliveryId === undefined) return
    await store.releaseDelivery?.(connectorId, deliveryId).catch(() => undefined)
  }

  return {
    apply,

    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    async webhook(connectorId, request) {
      const connector = connectors.get(connectorId)
      const spec = connector?.webhooks
      if (!connector || !spec) return { status: 404, body: 'Not found' }
      const answer = await verified(spec, request, authContext(connector))
      if (answer) return answer

      // An empty id is no id: the store refuses it, and it cannot tell two deliveries apart.
      const deliveryId = spec.deliveryId?.(request) || undefined
      if (deliveryId !== undefined && !(await store.claimDelivery(connector.id, deliveryId))) {
        return { status: 200, body: 'Duplicate delivery' }
      }
      try {
        return await deliver(connector, spec, request)
      } catch {
        await release(connector.id, deliveryId)
        return { status: 500, body: 'The webhook failed' }
      }
    },
  }
}
