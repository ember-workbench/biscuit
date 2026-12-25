// The worker of Biscuit: backfill, polling, refetch (through `biscuit.apply`) and the sync status.
import { BiscuitError, isBiscuitError } from '@biscuit-ts/core'
import type {
  Biscuit,
  Connection,
  ConnectionStatus,
  Connector,
  Credentials,
  HttpClient,
  HttpRequest,
  HttpResponse,
  RateLimit,
  Store,
  SyncContext,
  SyncPage,
  SyncResource,
  SyncState,
} from '@biscuit-ts/core'
import { isFunction, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import { deliveryLease, storeLease } from './lease.js'
import type { Lease, LeaseProvider } from './lease.js'
import { nextStatus } from './lifecycle.js'
import type { LifecycleEvent } from './lifecycle.js'
import { failedText, failuresOf, limitedText, readIssue, safeErrorText } from './sync-state.js'

// ───────────────────────────── Options ─────────────────────────────

export type LogFields = Readonly<Record<string, unknown>>

/** A structured logger. Each method is optional. The worker never passes a secret. */
export interface WorkerLogger {
  debug?(message: string, fields?: LogFields): void
  info?(message: string, fields?: LogFields): void
  warn?(message: string, fields?: LogFields): void
  error?(message: string, fields?: LogFields): void
}

export interface BackoffOptions {
  /** The wait after the first failure. Default 5000. */
  readonly baseMs?: number
  /** Each failure in a row multiplies the wait by this. Default 2. */
  readonly factor?: number
  /** The longest wait. Default 900000 (15 minutes). */
  readonly maxMs?: number
}

type Source<T> = T | (() => T | Promise<T>)

export interface WorkerOptions {
  /**
   * The tenants to sync. A function runs again on each pass. Optional when the store has
   * `listSyncableConnections`: with neither `tenants` nor `connections`, the worker syncs each
   * connection of the store that is not removed. A store with no such method needs one of the two.
   */
  readonly tenants?: Source<readonly string[]>
  /** Instead of `tenants`: the connections to sync, for a host app that has its own list. */
  readonly connections?: () => Promise<readonly Connection[]> | readonly Connection[]
  /** Pulls that run at one time in this process. Default 4. */
  readonly concurrency?: number
  /** Pulls of one connection that run at one time in this process. Default 1. */
  readonly perConnection?: number
  /** One turn of a resource reads this many pages at most, then the next resource runs. Default 20. */
  readonly slicePages?: number
  /** One turn of a resource starts no page after this time. Default 10000. */
  readonly sliceMs?: number
  /** For a resource with no `pollSeconds`. Default 300. */
  readonly defaultPollSeconds?: number
  readonly backoff?: BackoffOptions
  /** Failures in a row of one resource that make the connection `degraded`. Default 3. */
  readonly degradedAfter?: number
  /** The wait for a rate limit with no reset time. Default 60000. */
  readonly rateLimitFallbackMs?: number
  /** The loop of `start()` looks for new work this often at least. Default 5000. */
  readonly idleMs?: number
  /** The loop waits this long when due work could not run (another worker has the lease). Default 1000. */
  readonly retryMs?: number
  /**
   * The lease across worker processes. Default: `storeLease(biscuit.store, { ttlMs: leaseMs })`
   * when the store has `lease`, else `deliveryLease(biscuit.store, { leaseMs })`.
   */
  readonly lease?: LeaseProvider
  /** The time to live of the default lease (or the window of `deliveryLease`). Default 60000. */
  readonly leaseMs?: number
  /**
   * The count of records that a backfill will read, when the host app can know it. With it,
   * `status()` gives a percent. Without it, the percent is not known.
   */
  readonly estimateTotal?: (
    connection: Connection,
    resource: SyncResource,
  ) => Promise<number | undefined> | number | undefined
  readonly logger?: WorkerLogger
  readonly now?: () => Date
  /** Waits. Must resolve early when the signal aborts. Tests pass a fake. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface RunOnceOptions {
  /**
   * With a budget: runs pass after pass until nothing is due or the time is over. No page starts
   * after the budget; a page in flight finishes. Without one: one pass.
   */
  readonly budgetMs?: number
  /** Only these connections. */
  readonly connectionIds?: readonly string[]
}

export interface StopOptions {
  /** `true` aborts the pulls in flight (their pages are not stored, their cursors do not move). */
  readonly abort?: boolean
}

// ───────────────────────────── Results ─────────────────────────────

export interface RunSummary {
  readonly passes: number
  /** Turns of a resource that got the lease and ran. */
  readonly runs: number
  readonly pages: number
  /** Changes that went through `biscuit.apply`. */
  readonly changes: number
  readonly errors: number
  readonly rateLimited: number
  /** Turns that did not run: another worker had the lease, or the work was done already. */
  readonly skipped: number
  /** Resources that are still due now (an open backfill, or work the budget cut off). */
  readonly due: number
  readonly budgetExhausted: boolean
  /** The earliest time that a resource is due again, when one is known. */
  readonly nextRunAt?: string
}

export type ResourceActivity =
  'not-started' | 'backfill' | 'polling' | 'rate-limited' | 'failing' | 'stopped'

export interface ResourceSyncStatus {
  readonly resource: string
  readonly types: readonly string[]
  readonly phase: 'backfill' | 'poll'
  /** One word for a panel. `stopped`: the connection needs a new grant or is removed. */
  readonly activity: ResourceActivity
  /** `true` while this process runs a pull of the resource. Another process is not seen. */
  readonly running: boolean
  /** Changes that the resource wrote so far. */
  readonly records: number
  readonly pollSeconds: number
  readonly lastRunAt?: string
  readonly nextRunAt?: string
  /** The text of the last failure. Never a token. */
  readonly error?: string
  /** Failures in a row. */
  readonly failures: number
  /** Set while the worker waits for a rate limit of the service. */
  readonly rateLimitedUntil?: string
  readonly rateLimitWaitMs?: number
}

export interface BackfillProgress {
  readonly resourcesDone: number
  readonly resourcesTotal: number
  /** Changes written by each resource so far. */
  readonly records: number
  /** The expected count of records, when `estimateTotal` gave one for each open resource. */
  readonly total?: number
  /** 0 to 100. `undefined` when it cannot be known. */
  readonly percent?: number
  /** `false`: the service gave no total, so there is no honest percent. */
  readonly known: boolean
  /** One plain sentence for the panel. */
  readonly note: string
}

export interface ConnectionSyncStatus {
  readonly connectionId: string
  readonly tenant: string
  readonly connector: string
  readonly status: ConnectionStatus
  readonly resources: readonly ResourceSyncStatus[]
  readonly backfill: BackfillProgress
}

interface ResourceEvent {
  readonly connectionId: string
  readonly tenant: string
  readonly connector: string
  readonly resource: string
}

export interface WorkerEvents {
  /** One page is in the mirror and its cursor is stored. */
  page: ResourceEvent & {
    readonly phase: 'backfill' | 'poll'
    readonly changes: number
    readonly records: number
    readonly done: boolean
  }
  /** A pull or an apply failed. `message` holds no token. */
  error: ResourceEvent & {
    readonly code: string
    readonly message: string
    readonly failures: number
    readonly nextRunAt?: string
  }
  'rate-limit': ResourceEvent & { readonly until: string; readonly waitMs: number }
  'status-change': {
    readonly connectionId: string
    readonly tenant: string
    readonly from: ConnectionStatus
    readonly to: ConnectionStatus
    readonly event: LifecycleEvent
    /** `false`: another process wrote the status first, and the worker only saw it. */
    readonly written: boolean
  }
  /** A pass of the `start()` loop found nothing to run. */
  idle: { readonly nextRunAt?: string }
}

export interface Worker {
  /** Starts the long-lived loop. A second call does nothing. */
  start(): void
  /** Stops the loop, waits for each page in flight and for its cursor write. */
  stop(options?: StopOptions): Promise<void>
  runOnce(options?: RunOnceOptions): Promise<RunSummary>
  /** Throws `BiscuitError('NOT_FOUND')` when no tenant of the worker has the id. */
  status(connectionId: string, options?: { tenant?: string }): Promise<ConnectionSyncStatus>
  /** Returns a function that removes the listener. */
  on<E extends keyof WorkerEvents>(
    event: E,
    listener: (payload: WorkerEvents[E]) => void,
  ): () => void
}

// ───────────────────────────── Internals ─────────────────────────────

interface Task {
  readonly connection: Connection
  readonly connector: Connector
  readonly resource: SyncResource
  readonly dueAt: number
}

interface SliceResult {
  ran: boolean
  pages: number
  changes: number
  errors: number
  rateLimited: number
  /** The resource wants another turn now. */
  stillDue: boolean
  nextRunAt?: number
}

/** The counts that a pass and a run add up. */
interface Counts {
  runs: number
  pages: number
  changes: number
  errors: number
  rateLimited: number
  skipped: number
}

interface PassResult extends Counts {
  due: number
  nextRunAt?: number
}

/** One turn of one resource, under its lease. */
interface Turn {
  readonly connector: Connector
  readonly resource: SyncResource
  readonly lease: Lease
  readonly controller: AbortController
  /** The end of the budget of `runOnce`. */
  readonly deadline: number | undefined
  /** No page starts after this time, but for the first one. */
  readonly sliceEnd: number
  readonly context: SyncContext
  readonly result: SliceResult
  connection: Connection
  state: SyncState
  /** The last rate limit that the service stated in a response of this page. */
  observed: RateLimit | undefined
}

type TurnStart = Pick<Turn, 'lease' | 'controller' | 'deadline' | 'result'>

/** A failed pull: the error in a text with no secret, and the time of the failure. */
interface Failure {
  readonly time: Date
  readonly code: string
  readonly message: string
}

const SKIP_STATUSES: ReadonlySet<ConnectionStatus> = new Set([
  'removed',
  'needs-reauth',
  'connecting',
])

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const time = Date.parse(value)
  return Number.isNaN(time) ? undefined : time
}

function earliest(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.min(a, b)
}

function interleave<T>(lists: readonly (readonly T[])[]): T[] {
  const out: T[] = []
  const longest = Math.max(0, ...lists.map(list => list.length))
  for (let index = 0; index < longest; index += 1) {
    for (const list of lists) {
      const item = list[index]
      if (item !== undefined) out.push(item)
    }
  }
  return out
}

function rotate<T>(list: readonly T[], by: number): T[] {
  if (list.length === 0) return []
  const start = by % list.length
  return [...list.slice(start), ...list.slice(0, start)]
}

/**
 * The fair order of one pass: one task of each tenant in turn, and inside a tenant one task of
 * each connection in turn. Each task is one bounded turn, so no tenant waits for the whole
 * backfill of another tenant.
 */
function fairOrder(tasks: readonly Task[], rotation: number): Task[] {
  const tenants = new Map<string, Map<string, Task[]>>()
  for (const task of tasks) {
    let connections = tenants.get(task.connection.tenant)
    if (!connections) tenants.set(task.connection.tenant, (connections = new Map()))
    let list = connections.get(task.connection.id)
    if (!list) connections.set(task.connection.id, (list = []))
    list.push(task)
  }
  const queues = [...tenants.values()].map(connections => {
    const lists = [...connections.values()]
    for (const list of lists) list.sort((a, b) => a.dueAt - b.dueAt)
    lists.sort((a, b) => (a[0]?.dueAt ?? 0) - (b[0]?.dueAt ?? 0))
    return interleave(lists)
  })
  return interleave(rotate(queues, rotation))
}

function rateLimitOf(error: unknown): RateLimit | undefined {
  if (!isBiscuitError(error) || !isPlainObject(error.details)) return undefined
  const limit = error.details.rateLimit
  if (!isPlainObject(limit)) return undefined
  return {
    ...(isNumber(limit.remaining) ? { remaining: limit.remaining } : {}),
    ...(isString(limit.resetAt) ? { resetAt: limit.resetAt } : {}),
  }
}

/** The time to wait for, when the service said that the limit is used up. */
function waitOf(limit: RateLimit | undefined, time: number): number | undefined {
  if (!limit || limit.remaining === undefined || limit.remaining > 0) return undefined
  return timeAfter(limit.resetAt, time)
}

/** The time of a text, when it is after `time`. */
function timeAfter(value: string | undefined, time: number): number | undefined {
  const parsed = parseTime(value)
  return parsed !== undefined && parsed > time ? parsed : undefined
}

const isoTime = (time: number): string => new Date(time).toISOString()

/** The keys that have a value. */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T
}

const emptySlice = (): SliceResult => ({
  ran: false,
  pages: 0,
  changes: 0,
  errors: 0,
  rateLimited: 0,
  stillDue: false,
})

const COUNTS = ['runs', 'pages', 'changes', 'errors', 'rateLimited', 'skipped'] as const

const emptyCounts = (): Counts => ({
  runs: 0,
  pages: 0,
  changes: 0,
  errors: 0,
  rateLimited: 0,
  skipped: 0,
})

function addCounts(total: Counts, more: Counts): void {
  for (const key of COUNTS) total[key] += more[key]
}

/** Adds the result of one turn to the result of its pass. */
function addSlice(result: PassResult, slice: SliceResult): void {
  addCounts(result, { ...slice, runs: slice.ran ? 1 : 0, skipped: slice.ran ? 0 : 1 })
  if (slice.stillDue) result.due += 1
  else if (slice.nextRunAt !== undefined) {
    result.nextRunAt = earliest(result.nextRunAt, slice.nextRunAt)
  }
}

/** `true` for a pass that read a page and left work that is due now. */
const isOpen = ({ due, pages }: PassResult): boolean => due > 0 && pages > 0

const nextRun = ({ nextRunAt }: PassResult): { nextRunAt?: string } =>
  nextRunAt === undefined ? {} : { nextRunAt: isoTime(nextRunAt) }

/** The HTTP client of a context, which also tells the rate limit of each response. */
function watchedHttp(
  http: HttpClient,
  connector: Connector,
  onLimit: (limit: RateLimit) => void,
): HttpClient {
  return {
    async request<T = unknown>(request: HttpRequest): Promise<HttpResponse<T>> {
      const response = await http.request<T>(request)
      const { status, headers } = response
      const limit = connector.rateLimit?.({ status, headers })
      if (limit) onLimit(limit)
      return response
    },
  }
}

/** The lifecycle event that the sync states of a connection ask for, when there is one. */
function wantedEvent(
  status: ConnectionStatus,
  resources: readonly SyncResource[],
  states: readonly SyncState[],
  degradedAfter: number,
): LifecycleEvent | undefined {
  const byName = new Map(states.map(state => [state.resource, state]))
  const failing = resources.some(resource => failuresOf(byName.get(resource.name)) >= degradedAfter)
  const allPolling = resources.every(resource => byName.get(resource.name)?.phase === 'poll')
  switch (status) {
    case 'backfill':
    case 'live':
      return failing ? 'degrade' : syncEvent(status, allPolling)
    case 'degraded':
      return failing ? undefined : syncEvent(status, allPolling)
    default:
      return undefined
  }
}

/** The event of a connection with no failing resource. */
function syncEvent(
  status: 'backfill' | 'live' | 'degraded',
  allPolling: boolean,
): LifecycleEvent | undefined {
  if (allPolling)
    return ({ backfill: 'backfillDone', live: undefined, degraded: 'recover' } as const)[status]
  return ({ backfill: undefined, live: 'resync', degraded: 'resume' } as const)[status]
}

// ───────────────────────────── The options ─────────────────────────────

const atLeast = (least: number, value: number | undefined, byDefault: number): number =>
  Math.max(least, value ?? byDefault)
const wholeAtLeastOne = (value: number | undefined, byDefault: number): number =>
  Math.max(1, Math.trunc(value ?? byDefault))

/** The numbers of the options, with the defaults and the limits. */
function limitsOf(options: WorkerOptions) {
  const { backoff } = options
  const backoffBaseMs = atLeast(1, backoff?.baseMs, 5000)
  return {
    concurrency: wholeAtLeastOne(options.concurrency, 4),
    perConnection: wholeAtLeastOne(options.perConnection, 1),
    slicePages: wholeAtLeastOne(options.slicePages, 20),
    sliceMs: atLeast(0, options.sliceMs, 10_000),
    defaultPollSeconds: atLeast(1, options.defaultPollSeconds, 300),
    backoffBaseMs,
    backoffFactor: atLeast(1, backoff?.factor, 2),
    backoffMaxMs: atLeast(backoffBaseMs, backoff?.maxMs, 900_000),
    degradedAfter: wholeAtLeastOne(options.degradedAfter, 3),
    rateLimitFallbackMs: atLeast(1000, options.rateLimitFallbackMs, 60_000),
    idleMs: atLeast(1, options.idleMs, 5000),
    retryMs: atLeast(1, options.retryMs, 1000),
  }
}

/** The lease of the options, else the one that the store can give. */
function leasesOf(store: Store, options: WorkerOptions, now: () => Date): LeaseProvider {
  if (options.lease) return options.lease
  const { leaseMs } = options
  const lease = store.lease
  if (!isFunction(lease)) return deliveryLease(store, defined({ now, leaseMs }))
  return storeLease(
    { lease: (key, ttlMs) => lease.call(store, key, ttlMs) },
    defined({ now, ttlMs: leaseMs }),
  )
}

// ───────────────────────────── One page ─────────────────────────────

/** The state of a resource that no worker read yet. */
const firstState = (connection: Connection, resource: SyncResource): SyncState => ({
  connectionId: connection.id,
  resource: resource.name,
  phase: 'backfill',
  records: 0,
})

/** Where the resource is after a page: its phase and its cursor. */
function stateAfter(
  { state, connection, resource }: Turn,
  { done, cursor, nextPoll }: SyncPage,
): Pick<SyncState, 'connectionId' | 'resource' | 'phase' | 'cursor'> {
  const next = cursor ?? state.cursor
  return defined({
    connectionId: connection.id,
    resource: resource.name,
    phase: done ? 'poll' : state.phase,
    cursor: done ? (nextPoll ?? next) : next,
  })
}

const eventOf = ({ connection, resource }: Turn): ResourceEvent => ({
  connectionId: connection.id,
  tenant: connection.tenant,
  connector: connection.connector,
  resource: resource.name,
})

// ───────────────────────────── The connections ─────────────────────────────

const resolveTenants = async (
  source: NonNullable<WorkerOptions['tenants']>,
): Promise<readonly string[]> => (isFunction(source) ? await source() : source)

/** Each connection of the store that is not removed, when the store can list them. */
async function syncableConnections(store: Store): Promise<Connection[]> {
  if (!isFunction(store.listSyncableConnections)) return []
  const all: Connection[] = []
  let cursor: string | undefined
  for (let page = 0; page < 10_000; page += 1) {
    const result = await store.listSyncableConnections(defined({ limit: 500, cursor }))
    all.push(...result.connections)
    cursor = result.cursor
    if (cursor === undefined) break
  }
  return all
}

/** The connections of the worker: of the `connections` option, of its tenants, or of the store. */
async function allConnections(store: Store, options: WorkerOptions): Promise<Connection[]> {
  if (options.connections) return [...(await options.connections())]
  if (options.tenants === undefined) return syncableConnections(store)
  const all: Connection[] = []
  for (const tenant of await resolveTenants(options.tenants)) {
    all.push(...(await store.listConnections(tenant)))
  }
  return all
}

async function connectionOfTenants(
  store: Store,
  tenants: readonly string[],
  connectionId: string,
): Promise<Connection | undefined> {
  for (const tenant of tenants) {
    const found = await store.getConnection(tenant, connectionId)
    if (found) return found
  }
  return undefined
}

/** One connection of the worker by its id. With `tenant`, a connection of that tenant. */
async function findConnection(
  store: Store,
  options: WorkerOptions,
  connectionId: string,
  tenant: string | undefined,
): Promise<Connection | undefined> {
  if (tenant !== undefined) return connectionOfTenants(store, [tenant], connectionId)
  if (!options.connections && options.tenants !== undefined) {
    return connectionOfTenants(store, await resolveTenants(options.tenants), connectionId)
  }
  const found = (await allConnections(store, options)).find(({ id }) => id === connectionId)
  if (!found || !options.connections) return found
  return (await store.getConnection(found.tenant, found.id)) ?? found
}

// ───────────────────────────── The events ─────────────────────────────

type Emit = <E extends keyof WorkerEvents>(event: E, payload: WorkerEvents[E]) => void

function createEvents(logger: WorkerLogger): { readonly emit: Emit; readonly on: Worker['on'] } {
  const listeners = new Map<keyof WorkerEvents, Set<(payload: never) => void>>()

  function emit<E extends keyof WorkerEvents>(event: E, payload: WorkerEvents[E]): void {
    for (const listener of [...(listeners.get(event) ?? [])]) {
      try {
        ;(listener as (payload: WorkerEvents[E]) => void)(payload)
      } catch (error) {
        logger.warn?.('A worker listener threw.', { event, error: safeErrorText(error) })
      }
    }
  }

  function on<E extends keyof WorkerEvents>(
    event: E,
    listener: (payload: WorkerEvents[E]) => void,
  ): () => void {
    let set = listeners.get(event)
    if (!set) listeners.set(event, (set = new Set()))
    set.add(listener as (payload: never) => void)
    return () => void set.delete(listener as (payload: never) => void)
  }

  return { emit, on }
}

// ───────────────────────────── The lifecycle ─────────────────────────────

/** Writes the status of a connection, as its lifecycle machine permits. */
function createLifecycle(
  store: Store,
  facts: { readonly logger: WorkerLogger; readonly emit: Emit; readonly degradedAfter: number },
) {
  const { logger, emit, degradedAfter } = facts

  /**
   * Sends one event to the lifecycle machine, at the status that the store has now. The store
   * gets the new status only when the machine takes the transition.
   */
  async function advance(known: Connection, event: LifecycleEvent): Promise<Connection> {
    const fresh = await store.getConnection(known.tenant, known.id)
    if (!fresh) return known
    const to = nextStatus(fresh.status, event)
    if (to === undefined) {
      reportRefused(known, fresh, event)
      return fresh
    }
    const updated = await store.updateConnection(fresh.tenant, fresh.id, { status: to })
    const change = {
      connectionId: fresh.id,
      tenant: fresh.tenant,
      from: fresh.status,
      to,
      event,
    }
    logger.info?.('The connection changed its status.', { ...change })
    emit('status-change', { ...change, written: true })
    return updated
  }

  /** The lifecycle machine did not take the event at the status that the store has. */
  function reportRefused(known: Connection, fresh: Connection, event: LifecycleEvent): void {
    if (fresh.status === known.status) {
      logger.debug?.('The lifecycle refused an event.', {
        connectionId: fresh.id,
        status: fresh.status,
        event,
      })
      return
    }
    // Another process moved it (core writes `needs-reauth` itself). Report what we see.
    emit('status-change', {
      connectionId: fresh.id,
      tenant: fresh.tenant,
      from: known.status,
      to: fresh.status,
      event,
      written: false,
    })
  }

  /** Brings the stored status in line with the sync states of the connection. */
  async function settle(connection: Connection, connector: Connector): Promise<Connection> {
    const fresh = await store.getConnection(connection.tenant, connection.id)
    if (!fresh) return connection
    const states = await store.listSyncStates(fresh.id)
    const event = wantedEvent(fresh.status, connector.sync ?? [], states, degradedAfter)
    return event ? advance(fresh, event) : fresh
  }

  return { advance, settle }
}

// ───────────────────────────── Rate limits and failures ─────────────────────────────

/** A rate limit belongs to the grant, so each resource of the connection waits for it. */
interface Waits {
  /** The time until which the connection waits. 0: it does not wait. */
  until(connectionId: string): number
  forget(connectionId: string): void
  note(connection: Connection, resource: SyncResource, until: number, time: number): void
}

function createWaits(logger: WorkerLogger, emit: Emit): Waits {
  const connectionWait = new Map<string, number>()

  function note(connection: Connection, resource: SyncResource, until: number, time: number): void {
    connectionWait.set(connection.id, Math.max(connectionWait.get(connection.id) ?? 0, until))
    const payload = {
      connectionId: connection.id,
      tenant: connection.tenant,
      connector: connection.connector,
      resource: resource.name,
      until: isoTime(until),
      waitMs: until - time,
    }
    logger.info?.('The service rate limit is used up. The worker waits.', payload)
    emit('rate-limit', payload)
  }

  return {
    until: connectionId => connectionWait.get(connectionId) ?? 0,
    forget: connectionId => void connectionWait.delete(connectionId),
    note,
  }
}

interface FailureTools {
  readonly logger: WorkerLogger
  readonly emit: Emit
  readonly limits: ReturnType<typeof limitsOf>
  readonly now: () => Date
  readonly lifecycle: ReturnType<typeof createLifecycle>
  readonly waits: Waits
}

/** Makes the function that stores and reports a pull that failed. */
function createFailures(
  store: Store,
  { logger, emit, limits, now, lifecycle, waits }: FailureTools,
): (turn: Turn, error: unknown) => Promise<void> {
  async function fail(turn: Turn, error: unknown): Promise<void> {
    const time = now()
    const credentials = await credentialsOf(turn.connection)
    const message = safeErrorText(error, credentials)
    if (isBiscuitError(error, 'RATE_LIMITED')) return waitForLimit(turn, error, time)
    turn.result.errors += 1
    const code = isBiscuitError(error) ? error.code : 'ERROR'
    if (code === 'NEEDS_REAUTH') return needsReauth(turn, { time, code, message })
    return backOff(turn, { time, code, message })
  }

  async function credentialsOf(connection: Connection): Promise<Credentials | undefined> {
    try {
      return await store.getCredentials(connection.id)
    } catch {
      return undefined
    }
  }

  /** The service said that the limit is used up. It is no failure of the resource. */
  async function waitForLimit(turn: Turn, error: unknown, time: Date): Promise<void> {
    const { connection, state, result } = turn
    const limit = rateLimitOf(error) ?? turn.observed
    const until =
      timeAfter(limit?.resetAt, time.getTime()) ?? time.getTime() + limits.rateLimitFallbackMs
    await store.setSyncState({
      ...state,
      lastRunAt: time.toISOString(),
      nextRunAt: isoTime(until),
      error: limitedText(new Date(until)),
    })
    result.rateLimited += 1
    result.nextRunAt = until
    waits.note(connection, turn.resource, until, time.getTime())
  }

  async function needsReauth(turn: Turn, { time, code, message }: Failure): Promise<void> {
    const failures = failuresOf(turn.state) + 1
    // No retry time: the resource is due as soon as a person connects again.
    await store.setSyncState({
      ...turn.state,
      lastRunAt: time.toISOString(),
      nextRunAt: time.toISOString(),
      error: failedText(failures, message),
    })
    logger.warn?.('The connection needs a new grant.', { ...eventOf(turn), error: message })
    emit('error', { ...eventOf(turn), code, message, failures })
    await lifecycle.advance(turn.connection, 'expire')
  }

  async function backOff(turn: Turn, { time, code, message }: Failure): Promise<void> {
    const failures = failuresOf(turn.state) + 1
    const { backoffBaseMs, backoffFactor, backoffMaxMs } = limits
    const wait = Math.min(backoffBaseMs * backoffFactor ** (failures - 1), backoffMaxMs)
    const nextRunAt = time.getTime() + wait
    await store.setSyncState({
      ...turn.state,
      lastRunAt: time.toISOString(),
      nextRunAt: isoTime(nextRunAt),
      error: failedText(failures, message),
    })
    turn.result.nextRunAt = nextRunAt
    const event = eventOf(turn)
    const next = { failures, nextRunAt: isoTime(nextRunAt) }
    logger.warn?.('A pull failed. The worker backs off.', {
      ...event,
      code,
      error: message,
      ...next,
    })
    emit('error', { ...event, code, message, ...next })
    if (failures >= limits.degradedAfter) await lifecycle.settle(turn.connection, turn.connector)
  }

  return fail
}

// ───────────────────────────── The status ─────────────────────────────

/** The sum of the records that each resource has, and the sum that the host app expects. */
async function estimate(
  connection: Connection,
  resources: readonly SyncResource[],
  list: readonly ResourceSyncStatus[],
  options: WorkerOptions,
): Promise<{ total: number; read: number } | undefined> {
  if (!options.estimateTotal) return undefined
  let total = 0
  let read = 0
  for (const [index, resource] of resources.entries()) {
    const item = list[index]
    if (!item) return undefined
    read += item.records
    // A finished resource counts in full.
    if (item.phase === 'poll') total += item.records
    else {
      const expected = await options.estimateTotal(connection, resource)
      if (!isCount(expected)) return undefined
      total += Math.max(expected, item.records)
    }
  }
  return { total, read }
}

const isCount = (value: unknown): value is number =>
  isNumber(value) && Number.isFinite(value) && value > 0

async function progressOf(
  connection: Connection,
  resources: readonly SyncResource[],
  list: readonly ResourceSyncStatus[],
  options: WorkerOptions,
): Promise<BackfillProgress> {
  const resourcesTotal = list.length
  const resourcesDone = list.filter(item => item.phase === 'poll').length
  const records = list.reduce((sum, item) => sum + item.records, 0)
  const counts = { resourcesDone, resourcesTotal, records }
  if (resourcesDone === resourcesTotal) {
    const note =
      resourcesTotal === 0 ? 'This connector has nothing to sync.' : 'The backfill is complete.'
    return { ...counts, percent: 100, known: true, note }
  }
  const sums = await estimate(connection, resources, list, options)
  return sums ? knownProgress(counts, sums) : unknownProgress(counts)
}

type ProgressCounts = Pick<BackfillProgress, 'resourcesDone' | 'resourcesTotal' | 'records'>

const unknownProgress = (counts: ProgressCounts): BackfillProgress => ({
  ...counts,
  known: false,
  note:
    `The backfill finished ${counts.resourcesDone} of ${counts.resourcesTotal} resources and read ` +
    `${counts.records} records. The service gives no total, so the percent is not known.`,
})

const knownProgress = (
  counts: ProgressCounts,
  { total, read }: { readonly total: number; readonly read: number },
): BackfillProgress => ({
  ...counts,
  total,
  // 100 is for a complete backfill only.
  percent: Math.min(99, Math.floor((read / total) * 100)),
  known: true,
  note: `The backfill read ${read} of about ${total} records. The total is an estimate of the host app.`,
})

/** One word for a panel. */
function activityOf(
  state: SyncState | undefined,
  facts: { readonly failed: boolean; readonly waiting: boolean; readonly stopped: boolean },
): ResourceActivity {
  if (facts.stopped) return 'stopped'
  if (facts.waiting) return 'rate-limited'
  if (facts.failed) return 'failing'
  if (!state) return 'not-started'
  return state.phase === 'poll' ? 'polling' : 'backfill'
}

/** What the error text of a sync state says at a time. */
function stateFacts(state: SyncState | undefined, time: number) {
  const issue = readIssue(state?.error)
  const until = issue.kind === 'rate-limited' ? timeAfter(issue.until, time) : undefined
  return {
    failure: issue.kind === 'failed' ? issue : undefined,
    wait:
      until === undefined
        ? {}
        : { rateLimitedUntil: isoTime(until), rateLimitWaitMs: until - time },
    waiting: until !== undefined,
  }
}

function createConnectorLookup(
  biscuit: Biscuit,
  logger: WorkerLogger,
): (connection: Connection) => Connector | undefined {
  const unknownConnectors = new Set<string>()

  /** The connector of a connection. A connector that is not known gives one warning. */
  function connectorOf({ connector: id }: Connection): Connector | undefined {
    const connector = biscuit.connectors.get(id)
    if (!connector && !unknownConnectors.has(id)) {
      unknownConnectors.add(id)
      logger.warn?.('A connection has a connector that this worker does not know.', {
        connector: id,
      })
    }
    return connector
  }

  return connectorOf
}

interface QueueHooks {
  canStart(): boolean
  /** `true` while the connection of the task waits for a rate limit. */
  isWaiting(task: Task): boolean
  /** Must not reject. */
  run(task: Task): Promise<void>
}

/** Runs the tasks of a queue, some at one time. It leaves the tasks that it did not start. */
async function runQueue(
  queue: Task[],
  limits: { readonly concurrency: number; readonly perConnection: number },
  hooks: QueueHooks,
): Promise<void> {
  const inFlight = new Set<Promise<void>>()
  const busy = new Map<string, number>()
  const busyWith = (task: Task): number => busy.get(task.connection.id) ?? 0
  /** Takes the first task whose connection is free out of the queue. */
  const take = (): Task | undefined => {
    const index = queue.findIndex(
      task => busyWith(task) < limits.perConnection && !hooks.isWaiting(task),
    )
    return index < 0 ? undefined : queue.splice(index, 1)[0]
  }
  const start = (task: Task): void => {
    busy.set(task.connection.id, busyWith(task) + 1)
    const run: Promise<void> = hooks.run(task).finally(() => {
      busy.set(task.connection.id, busyWith(task) - 1)
      inFlight.delete(run)
    })
    inFlight.add(run)
  }
  for (;;) {
    const task = hooks.canStart() && inFlight.size < limits.concurrency ? take() : undefined
    if (task) start(task)
    else if (inFlight.size === 0) return
    else await Promise.race(inFlight)
  }
}

/** The key of one resource of one connection. */
const keyOf = (connectionId: string, resource: string): string => `${connectionId}/${resource}`

/** Makes `status()` of a worker. `running` has the keys that the worker runs now. */
function createStatus(
  biscuit: Biscuit,
  options: WorkerOptions,
  facts: { readonly now: () => Date; readonly running: ReadonlySet<string> },
): Worker['status'] {
  const { store } = biscuit
  const { now, running } = facts
  const { defaultPollSeconds } = limitsOf(options)

  async function status(
    connectionId: string,
    request: { tenant?: string } = {},
  ): Promise<ConnectionSyncStatus> {
    const connection = await findConnection(store, options, connectionId, request.tenant)
    if (!connection) {
      throw new BiscuitError('NOT_FOUND', `Connection ${connectionId} was not found.`)
    }
    const resources = biscuit.connectors.get(connection.connector)?.sync ?? []
    const states = new Map(
      (await store.listSyncStates(connection.id)).map(state => [state.resource, state]),
    )
    const time = now().getTime()
    const list = resources.map(resource =>
      resourceStatus(connection, resource, states.get(resource.name), time),
    )
    return {
      connectionId: connection.id,
      tenant: connection.tenant,
      connector: connection.connector,
      status: connection.status,
      resources: list,
      backfill: await progressOf(connection, resources, list, options),
    }
  }

  function resourceStatus(
    connection: Connection,
    resource: SyncResource,
    state: SyncState | undefined,
    time: number,
  ): ResourceSyncStatus {
    const stopped = connection.status === 'needs-reauth' || connection.status === 'removed'
    const { failure, wait, waiting } = stateFacts(state, time)
    return {
      resource: resource.name,
      types: resource.types,
      phase: state?.phase ?? 'backfill',
      activity: activityOf(state, { failed: failure !== undefined, waiting, stopped }),
      running: running.has(keyOf(connection.id, resource.name)),
      records: state?.records ?? 0,
      pollSeconds: resource.pollSeconds ?? defaultPollSeconds,
      ...defined({
        lastRunAt: state?.lastRunAt,
        nextRunAt: state?.nextRunAt,
        error: failure?.message,
      }),
      failures: failure?.failures ?? 0,
      ...wait,
    }
  }

  return status
}

// ───────────────────────────── createWorker ─────────────────────────────

export function createWorker(biscuit: Biscuit, options: WorkerOptions = {}): Worker {
  const { store } = biscuit
  const now = options.now ?? (() => new Date())
  const sleep = options.sleep ?? defaultSleep
  const logger = options.logger ?? {}
  const limits = limitsOf(options)
  const { degradedAfter, idleMs, retryMs } = limits
  const leases = leasesOf(store, options, now)
  const { emit, on } = createEvents(logger)
  const lifecycle = createLifecycle(store, { logger, emit, degradedAfter })
  const { advance, settle } = lifecycle
  const waits = createWaits(logger, emit)
  const connectorOf = createConnectorLookup(biscuit, logger)
  const fail = createFailures(store, { logger, emit, limits, now, lifecycle, waits })

  /** Keys of (connection, resource) that this process runs now. */
  const running = new Set<string>()
  const controllers = new Set<AbortController>()
  const activeRuns = new Set<Promise<unknown>>()
  let rotation = 0
  let stopping = false
  let loop: Promise<void> | undefined
  let wake = new AbortController()

  const isPast = (deadline: number | undefined): boolean =>
    deadline !== undefined && now().getTime() >= deadline

  // ── one turn of one resource ──

  async function runSlice(task: Task, deadline: number | undefined): Promise<SliceResult> {
    const key = keyOf(task.connection.id, task.resource.name)
    const result = emptySlice()
    if (running.has(key)) return result
    running.add(key)
    let lease: Lease | undefined
    const controller = new AbortController()
    controllers.add(controller)
    try {
      lease = await leases.acquire(key)
      if (lease) await runPages(await openTurn(task, { lease, controller, deadline, result }))
      // Another worker has it. The loop looks again after `retryMs`.
      else result.stillDue = true
    } catch (error) {
      // A store error outside a page. The state did not change; the next pass tries again.
      result.errors += 1
      result.stillDue = false
      result.nextRunAt = now().getTime() + retryMs
      logger.error?.('A turn of the worker failed.', {
        connectionId: task.connection.id,
        resource: task.resource.name,
        error: safeErrorText(error),
      })
    } finally {
      controllers.delete(controller)
      running.delete(key)
      if (lease) await lease.release().catch(() => undefined)
    }
    return result
  }

  /** Runs page after page until the turn is over. Each page stores its own cursor. */
  async function runPages(turn: Turn | undefined): Promise<void> {
    if (!turn) return
    let isOver = false
    while (!isOver) isOver = !canGoOn(turn) || !(await runPage(turn))
  }

  /** The turn of a task, or `undefined` when the work is not due any more. */
  async function openTurn(task: Task, given: TurnStart): Promise<Turn | undefined> {
    const { connector, resource } = task
    const { result } = given
    // Read again under the lease: another worker may have done the work a moment ago.
    const connection = await store.getConnection(task.connection.tenant, task.connection.id)
    if (!connection || SKIP_STATUSES.has(connection.status)) return undefined
    const state =
      (await store.getSyncState(connection.id, resource.name)) ?? firstState(connection, resource)
    const due = timeAfter(state.nextRunAt, now().getTime())
    if (due !== undefined) {
      result.nextRunAt = due
      return undefined
    }
    result.ran = true
    const base = biscuit.context(connection, given.controller.signal)
    const turn: Turn = {
      ...given,
      connector,
      resource,
      connection,
      state,
      observed: undefined,
      context: {
        ...base,
        http: watchedHttp(base.http, connector, limit => (turn.observed = limit)),
      },
      sliceEnd: now().getTime() + limits.sliceMs,
    }
    return turn
  }

  /** `false` when the turn must start no page. The resource is then still due. */
  function canGoOn({ deadline, lease, sliceEnd, result }: Turn): boolean {
    const time = now().getTime()
    const isHalted = stopping || (deadline !== undefined && time >= deadline)
    const isSliceOver = result.pages >= limits.slicePages || (result.pages > 0 && time >= sliceEnd)
    if (!isHalted && !isSliceOver && time < lease.expiresAt) return true
    result.stillDue = true
    return false
  }

  /** Reads, applies and stores one page. `false`: the turn is over. */
  async function runPage(turn: Turn): Promise<boolean> {
    const page = await pullPage(turn)
    if (!page) return false
    const { result } = turn
    const before = turn.state
    const time = now()
    const limitedUntil = waitOf(turn.observed, time.getTime())
    await storePage(turn, page, time, limitedUntil)

    const recovered = failuresOf(before) > 0 || turn.connection.status === 'degraded'
    const finishedBackfill = page.done && before.phase === 'backfill'
    if (recovered || finishedBackfill) {
      turn.connection = await settle(turn.connection, turn.connector)
    }
    turn.observed = undefined
    if (limitedUntil === undefined) return !page.done
    waits.note(turn.connection, turn.resource, limitedUntil, time.getTime())
    result.rateLimited += 1
    return false
  }

  /**
   * Stores the state after a page. A crash before this reads the page again: the changes are
   * upserts, so the mirror stays right.
   */
  async function storePage(
    turn: Turn,
    page: SyncPage,
    time: Date,
    limitedUntil: number | undefined,
  ): Promise<void> {
    const { result, state: before } = turn
    const nextRunAt = nextRunAfter(turn.resource, page, time.getTime(), limitedUntil)
    turn.state = {
      ...stateAfter(turn, page),
      lastRunAt: time.toISOString(),
      nextRunAt: isoTime(nextRunAt),
      records: before.records + page.changes.length,
      ...(limitedUntil === undefined ? {} : { error: limitedText(new Date(limitedUntil)) }),
    }
    await store.setSyncState(turn.state)
    result.pages += 1
    result.changes += page.changes.length
    result.nextRunAt = nextRunAt
    reportPage(turn, page, before)
  }

  /** Reads one page and applies it. `undefined` when nothing of it is in the mirror. */
  async function pullPage(turn: Turn): Promise<SyncPage | undefined> {
    const { resource, result } = turn
    try {
      const page = await resource.pull(turn.context, turn.state.cursor)
      if (!page.done && page.cursor === undefined) {
        throw new Error(
          `Resource "${resource.name}" returned a page with no cursor and done: false.`,
        )
      }
      if (await isLeaseLost(turn.lease)) {
        // The pull took longer than the lease. Another worker may run now, so this page
        // is dropped: nothing is written, and the cursor does not move.
        logger.warn?.('A pull outlived its lease. The page is dropped.', {
          connectionId: turn.connection.id,
          resource: resource.name,
        })
        result.stillDue = true
        return undefined
      }
      await biscuit.apply(turn.connection, page.changes)
      return page
    } catch (error) {
      if (turn.controller.signal.aborted) result.stillDue = true
      else await fail(turn, error)
      return undefined
    }
  }

  /** A lease that can renew asks the lock itself, right before the write of the page. */
  async function isLeaseLost(lease: Lease): Promise<boolean> {
    const kept = lease.renew ? await lease.renew() : true
    return !kept || now().getTime() >= lease.expiresAt
  }

  /** The time of the next page or of the next poll. Not before the end of a rate limit. */
  function nextRunAfter(
    { pollSeconds }: SyncResource,
    page: SyncPage,
    time: number,
    limitedUntil = time,
  ): number {
    const pollMs = Math.max(1, pollSeconds ?? limits.defaultPollSeconds) * 1000
    return Math.max(page.done ? time + pollMs : time, limitedUntil)
  }

  function reportPage(turn: Turn, page: SyncPage, before: SyncState): void {
    const { connection, connector, resource, state } = turn
    const { done, changes } = page
    emit('page', {
      connectionId: connection.id,
      tenant: connection.tenant,
      connector: connector.id,
      resource: resource.name,
      phase: before.phase,
      changes: changes.length,
      records: state.records,
      done,
    })
    logger.debug?.('A page is stored.', {
      connectionId: connection.id,
      resource: resource.name,
      phase: before.phase,
      changes: changes.length,
      done,
    })
  }

  // ── one pass ──

  /** Each resource of a connection, with the time when it is due. */
  async function tasksOf(listed: Connection, time: number): Promise<Task[]> {
    const connector = SKIP_STATUSES.has(listed.status) ? undefined : connectorOf(listed)
    if (!connector) return []
    const resources = connector.sync ?? []
    const states = await store.listSyncStates(listed.id)
    const wanted = wantedEvent(listed.status, resources, states, degradedAfter)
    const connection = wanted ? await advance(listed, wanted) : listed
    const byName = new Map(states.map(state => [state.resource, state]))
    const wait = waits.until(connection.id)
    if (wait <= time) waits.forget(connection.id)
    return resources.map(resource => {
      const dueAt = parseTime(byName.get(resource.name)?.nextRunAt) ?? 0
      return { connection, connector, resource, dueAt: wait > time ? Math.max(dueAt, wait) : dueAt }
    })
  }

  async function collect(
    only: readonly string[] | undefined,
  ): Promise<{ tasks: Task[]; nextRunAt: number | undefined }> {
    const time = now().getTime()
    const wanted = only && new Set(only)
    const tasks: Task[] = []
    let nextRunAt: number | undefined
    for (const listed of await allConnections(store, options)) {
      if (wanted && !wanted.has(listed.id)) continue
      for (const task of await tasksOf(listed, time)) {
        if (task.dueAt > time) nextRunAt = earliest(nextRunAt, task.dueAt)
        else tasks.push(task)
      }
    }
    return { tasks, nextRunAt }
  }

  async function pass(
    only: readonly string[] | undefined,
    deadline: number | undefined,
  ): Promise<PassResult> {
    const { tasks, nextRunAt } = await collect(only)
    const queue = fairOrder(tasks, rotation)
    rotation += 1
    const result: PassResult = { ...emptyCounts(), due: 0, ...defined({ nextRunAt }) }
    await runQueue(queue, limits, {
      canStart: () => !stopping && !isPast(deadline),
      isWaiting: ({ connection }) => waits.until(connection.id) > now().getTime(),
      run: async task => addSlice(result, await runSlice(task, deadline)),
    })
    // What is left: the budget or `stop()` cut it off, or its connection waits for a rate limit.
    for (const task of queue) {
      const wait = waits.until(task.connection.id)
      if (wait > now().getTime()) result.nextRunAt = earliest(result.nextRunAt, wait)
      else result.due += 1
    }
    return result
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    activeRuns.add(promise)
    const done = (): void => void activeRuns.delete(promise)
    promise.then(done, done)
    return promise
  }

  const deadlineOf = ({ budgetMs }: RunOnceOptions): number | undefined =>
    budgetMs === undefined ? undefined : now().getTime() + Math.max(0, budgetMs)

  async function runOnce(request: RunOnceOptions = {}): Promise<RunSummary> {
    const { connectionIds } = request
    const deadline = deadlineOf(request)
    const total = { passes: 0, ...emptyCounts() }
    let last: PassResult
    do {
      last = await pass(connectionIds, deadline)
      total.passes += 1
      addCounts(total, last)
    } while (deadline !== undefined && !stopping && isOpen(last) && !isPast(deadline))
    const { due } = last
    return { ...total, due, budgetExhausted: due > 0 && isPast(deadline), ...nextRun(last) }
  }

  async function runLoop(): Promise<void> {
    while (!stopping) {
      let result: PassResult
      try {
        result = await pass(undefined, undefined)
      } catch (error) {
        logger.error?.('A pass of the worker failed.', { error: safeErrorText(error) })
        await sleep(idleMs, wake.signal)
        continue
      }
      if (stopping) break
      const wait = waitAfter(result)
      if (result.due === 0 && result.runs === 0) emit('idle', nextRun(result))
      await sleep(wait, wake.signal)
    }
  }

  /** The time that the loop waits after a pass. */
  function waitAfter(result: PassResult): number {
    // An open backfill: go on at once, but let other work of the process run.
    if (isOpen(result)) return 0
    if (result.due > 0) return retryMs
    const { nextRunAt } = result
    const untilNext = nextRunAt === undefined ? idleMs : nextRunAt - now().getTime()
    return Math.min(idleMs, Math.max(1, untilNext))
  }

  // ── public ──

  const status = createStatus(biscuit, options, { now, running })

  function start(): void {
    if (loop) return
    stopping = false
    wake = new AbortController()
    loop = runLoop().finally(() => {
      loop = undefined
    })
  }

  async function stop(request: StopOptions = {}): Promise<void> {
    stopping = true
    wake.abort()
    if (request.abort) for (const controller of controllers) controller.abort()
    await Promise.allSettled([...(loop ? [loop] : []), ...activeRuns])
    stopping = false
  }

  return { start, stop, runOnce: request => track(runOnce(request)), status, on }
}
