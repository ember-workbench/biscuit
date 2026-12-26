// Reactive resources for plain typed objects (FR-10).
//
//   issues = query(this, () => ({ connectors: ['github'], type: 'issue', search: this.text }))
//
// Each function takes an owner (a component, a service, a route) and a thunk. The thunk reads
// tracked state. When that state changes, the resource loads again. The owner ends its life.
import { getOwner } from '@ember/owner'
import type Owner from '@ember/owner'
import { registerDestructor } from '@ember/destroyable'
import { isFunction } from '@sindresorhus/is'
import type {
  ActionMeta,
  Approval,
  Connection,
  Link,
  Query,
  QueryPage,
  RecordRef,
  StoredRecord,
} from '@biscuit-ts/core'
import type { ActionsFilter, ActionsPage, ConnectorSummary } from '@biscuit-ts/server/client'
import type BiscuitService from './services/biscuit.ts'
import type { LiveTarget } from './services/biscuit.ts'
import { Remote, type LiveHooks } from './remote.ts'

/** The `biscuit` service of the owner of `context`. `context` can be the owner itself. */
export function biscuitOf(context: object): BiscuitService {
  const owner = (getOwner(context) ?? context) as Partial<Owner>
  if (!isFunction(owner.lookup)) {
    throw new Error('A Biscuit resource needs an object with an owner: a component or a service.')
  }
  return (owner as Owner).lookup('service:biscuit')
}

export interface LiveOptions {
  /** The rooms to listen to. Default: `live.rooms(target)` of the adapter. */
  readonly rooms?: () => readonly string[]
}

const sameRef = (a: RecordRef, b: RecordRef): boolean =>
  a.connector === b.connector && a.type === b.type && a.id === b.id

function own<T extends { destroy(): void }>(owner: object, resource: T): T {
  registerDestructor(owner, () => resource.destroy())
  return resource
}

function roomsOf(
  service: BiscuitService,
  options: LiveOptions | undefined,
  target: LiveTarget,
): readonly string[] | undefined {
  return options?.rooms ? options.rooms() : service.live?.rooms?.(target)
}

// ───────────────────────────── query ─────────────────────────────

export class QueryResource {
  private readonly remote: Remote<Query, QueryPage>

  constructor(service: BiscuitService, thunk: () => Query | undefined, options?: LiveOptions) {
    const live: LiveHooks<Query, QueryPage> = {
      rooms: query => roomsOf(service, options, { connectors: query.connectors }),
      upsert: (remote, change) => {
        const shown = remote.value?.records.some(record => sameRef(record, change.ref)) ?? false
        const { record } = change
        if (shown && record) {
          remote.patch(page => ({
            ...page,
            records: page.records.map(old => (sameRef(old, change.ref) ? record : old)),
          }))
        } else {
          // A new record, or a notice with no data: only the server knows what the query shows.
          remote.revalidate()
        }
      },
      remove: (remote, ref) => {
        remote.patch(page => ({
          ...page,
          records: page.records.filter(record => !sameRef(record, ref)),
        }))
      },
    }
    this.remote = new Remote(service, thunk, (client, query) => client.query(query), live)
  }

  /** The records of each loaded page. Empty while the first page loads. */
  get records(): readonly StoredRecord[] {
    return this.remote.value?.records ?? []
  }
  get isLoading(): boolean {
    return this.remote.isLoading
  }
  get isLoadingMore(): boolean {
    return this.remote.isExtending
  }
  get error(): Error | undefined {
    return this.remote.error
  }
  /** `true` when the server has a next page. */
  get hasMore(): boolean {
    return this.remote.value?.cursor !== undefined
  }
  /** Loads the next page and adds its records. */
  loadMore = (): Promise<void> =>
    this.remote.extend(async (client, query, page) => {
      if (page.cursor === undefined) return latest => latest
      const next = await client.query({ ...query, cursor: page.cursor })
      return ({ cursor: _cursor, ...latest }) => ({
        ...latest,
        records: [...latest.records, ...next.records],
        ...(next.cursor === undefined ? {} : { cursor: next.cursor }),
      })
    })
  /** Loads the first page again. */
  reload = (): Promise<void> => this.remote.reload()
  /** Resolves when the request in flight ends. */
  get settled(): Promise<void> {
    return this.remote.settledPromise
  }
  destroy(): void {
    this.remote.destroy()
  }
}

/**
 * The records of a query of the mirror.
 *
 *     issues = query(this, () => ({ connectors: ['github'], type: 'issue' }))
 *     // {{#each this.issues.records as |record|}} … {{/each}}
 *
 * A thunk that returns `undefined` loads nothing.
 */
export function query(
  owner: object,
  thunk: () => Query | undefined,
  options?: LiveOptions,
): QueryResource {
  return own(owner, new QueryResource(biscuitOf(owner), thunk, options))
}

// ───────────────────────────── record ─────────────────────────────

/** `null`: the server has no such record, or the caller cannot see it. */
type RecordValue = { readonly record: StoredRecord | null }

export class RecordResource {
  private readonly remote: Remote<RecordRef, RecordValue>

  constructor(service: BiscuitService, thunk: () => RecordRef | undefined, options?: LiveOptions) {
    const live: LiveHooks<RecordRef, RecordValue> = {
      rooms: ref => roomsOf(service, options, { connectors: [ref.connector], ref }),
      upsert: (remote, change) => {
        const ref = remote.input
        if (!ref || !sameRef(ref, change.ref)) return
        const { record } = change
        if (record) remote.set({ record })
        else remote.revalidate()
      },
      remove: (remote, removed) => {
        const ref = remote.input
        if (ref && sameRef(ref, removed)) remote.set({ record: null })
      },
    }
    this.remote = new Remote(
      service,
      thunk,
      async (client, ref) => ({ record: (await client.records.get(ref)) ?? null }),
      live,
    )
  }

  get record(): StoredRecord | undefined {
    return this.remote.value?.record ?? undefined
  }
  /** `true` when the answer is here and there is no such record. */
  get isMissing(): boolean {
    return this.remote.value?.record === null
  }
  get isLoading(): boolean {
    return this.remote.isLoading
  }
  get error(): Error | undefined {
    return this.remote.error
  }
  reload = (): Promise<void> => this.remote.reload()
  get settled(): Promise<void> {
    return this.remote.settledPromise
  }
  destroy(): void {
    this.remote.destroy()
  }
}

/** One mirrored record: `record(this, () => ({ connector: 'github', type: 'issue', id }))`. */
export function record(
  owner: object,
  thunk: () => RecordRef | undefined,
  options?: LiveOptions,
): RecordResource {
  return own(owner, new RecordResource(biscuitOf(owner), thunk, options))
}

// ───────────────────────────── links ─────────────────────────────

export class LinksResource {
  private readonly remote: Remote<RecordRef, readonly Link[]>

  constructor(service: BiscuitService, thunk: () => RecordRef | undefined, options?: LiveOptions) {
    const touches = (links: readonly Link[] | undefined, own: RecordRef, ref: RecordRef) =>
      sameRef(own, ref) ||
      (links?.some(link => sameRef(link.from, ref) || sameRef(link.to, ref)) ?? false)
    const live: LiveHooks<RecordRef, readonly Link[]> = {
      rooms: ref => roomsOf(service, options, { connectors: [ref.connector], ref }),
      // The link pass runs when a record changes, so the links can be new.
      upsert: (remote, change) => {
        if (remote.input && touches(remote.value, remote.input, change.ref)) remote.revalidate()
      },
      remove: (remote, ref) => {
        remote.patch(links =>
          links.filter(link => !sameRef(link.from, ref) && !sameRef(link.to, ref)),
        )
      },
    }
    this.remote = new Remote(service, thunk, (client, ref) => client.records.links(ref), live)
  }

  get links(): readonly Link[] {
    return this.remote.value ?? []
  }
  get isLoading(): boolean {
    return this.remote.isLoading
  }
  get error(): Error | undefined {
    return this.remote.error
  }
  reload = (): Promise<void> => this.remote.reload()
  get settled(): Promise<void> {
    return this.remote.settledPromise
  }
  destroy(): void {
    this.remote.destroy()
  }
}

/** The links from and to a record. */
export function links(
  owner: object,
  thunk: () => RecordRef | undefined,
  options?: LiveOptions,
): LinksResource {
  return own(owner, new LinksResource(biscuitOf(owner), thunk, options))
}

// ───────────────────────────── connections and connectors ─────────────────────────────

export class ConnectionsResource {
  private readonly service: BiscuitService
  constructor(service: BiscuitService) {
    this.service = service
  }

  get connections(): readonly Connection[] {
    return this.service.connectionList.value ?? []
  }
  get isLoading(): boolean {
    return this.service.connectionList.isLoading
  }
  get error(): Error | undefined {
    return this.service.connectionList.error
  }
  reload = (): Promise<void> => this.service.connectionList.reload()
  get settled(): Promise<void> {
    return this.service.connectionList.settledPromise
  }
}

/**
 * Each connection of the tenant. The list is shared: `<BiscuitConnect>` changes it, and each
 * reader sees the change.
 */
export function connections(owner: object): ConnectionsResource {
  return new ConnectionsResource(biscuitOf(owner))
}

export class ConnectorsResource {
  private readonly service: BiscuitService
  constructor(service: BiscuitService) {
    this.service = service
  }

  get connectors(): readonly ConnectorSummary[] {
    return this.service.connectorList.value ?? []
  }
  get isLoading(): boolean {
    return this.service.connectorList.isLoading
  }
  get error(): Error | undefined {
    return this.service.connectorList.error
  }
  reload = (): Promise<void> => this.service.connectorList.reload()
  get settled(): Promise<void> {
    return this.service.connectorList.settledPromise
  }
}

/** Each connector of the server, with its auth kinds. Shared, like `connections`. */
export function connectors(owner: object): ConnectorsResource {
  return new ConnectorsResource(biscuitOf(owner))
}

// ───────────────────────────── approvals ─────────────────────────────

export interface ApprovalsFilter {
  readonly state?: Approval['state']
}

export class ApprovalsResource {
  private readonly remote: Remote<ApprovalsFilter, readonly Approval[]>
  private readonly service: BiscuitService

  constructor(service: BiscuitService, thunk: () => ApprovalsFilter | undefined) {
    this.service = service
    this.remote = new Remote<ApprovalsFilter, readonly Approval[]>(
      service,
      thunk,
      (client, filter) => client.approvals.list(filter),
    )
  }

  /**
   * The approvals of the filter. An approval that this tab decided keeps its place and shows
   * its new state. A pending approval that `biscuit.run` got in this tab is added.
   */
  get approvals(): readonly Approval[] {
    const loaded = this.remote.value
    if (!loaded) return []
    const filter = this.remote.input
    const known = new Set(loaded.map(approval => approval.id))
    const added = this.service.seenApprovals.filter(
      approval =>
        !known.has(approval.id) && (filter?.state === undefined || approval.state === filter.state),
    )
    return [...loaded.map(approval => this.service.latestApproval(approval)), ...added]
  }
  get isLoading(): boolean {
    return this.remote.isLoading
  }
  get error(): Error | undefined {
    return this.remote.error
  }
  reload = (): Promise<void> => this.remote.reload()
  get settled(): Promise<void> {
    return this.remote.settledPromise
  }
  destroy(): void {
    this.remote.destroy()
  }
}

/** The approvals that the caller can see: `approvals(this, () => ({ state: 'pending' }))`. */
export function approvals(
  owner: object,
  thunk: () => ApprovalsFilter | undefined = () => ({}),
): ApprovalsResource {
  return own(owner, new ApprovalsResource(biscuitOf(owner), thunk))
}

// ───────────────────────────── actions ─────────────────────────────

export class ActionsResource {
  private readonly remote: Remote<ActionsFilter, ActionsPage>

  constructor(service: BiscuitService, thunk: () => ActionsFilter | undefined) {
    this.remote = new Remote(service, thunk, (client, filter) => client.actions.list(filter))
  }

  get actions(): readonly ActionMeta[] {
    return this.remote.value?.actions ?? []
  }
  /** The count of the actions of the filter, on each page. */
  get total(): number {
    return this.remote.value?.total ?? 0
  }
  get isLoading(): boolean {
    return this.remote.isLoading
  }
  get isLoadingMore(): boolean {
    return this.remote.isExtending
  }
  get error(): Error | undefined {
    return this.remote.error
  }
  get hasMore(): boolean {
    return this.remote.value?.cursor !== undefined
  }
  loadMore = (): Promise<void> =>
    this.remote.extend(async (client, filter, page) => {
      if (page.cursor === undefined) return latest => latest
      const next = await client.actions.list({ ...filter, cursor: page.cursor })
      return latest => ({
        actions: [...latest.actions, ...next.actions],
        total: next.total,
        ...(next.cursor === undefined ? {} : { cursor: next.cursor }),
      })
    })
  reload = (): Promise<void> => this.remote.reload()
  get settled(): Promise<void> {
    return this.remote.settledPromise
  }
  destroy(): void {
    this.remote.destroy()
  }
}

/** The actions of the connectors: `actions(this, () => ({ connector: 'github', risk: 'read' }))`. */
export function actions(
  owner: object,
  thunk: () => ActionsFilter | undefined = () => ({}),
): ActionsResource {
  return own(owner, new ActionsResource(biscuitOf(owner), thunk))
}
